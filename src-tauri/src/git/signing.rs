//! Git invokes a private relay once. GPG can request a passphrase and retry the
//! same payload without running commit hooks again. Secrets remain in pipes.
use super::{
    bytes_to_os,
    process::{execute, read_output, supervise},
    Cancellation, GitError, Repo, Result, SigningPromptHandler, OUTPUT_LIMIT,
};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    net::Shutdown,
    os::{
        fd::AsRawFd,
        unix::{fs::PermissionsExt, net::UnixStream, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
};

fn io_error(error: io::Error) -> GitError {
    GitError::new("gitIoFailed", error)
}

pub(super) struct Signing {
    directory: tempfile::TempDir,
    _client: UnixStream,
    server: UnixStream,
    program: PathBuf,
    root: PathBuf,
}

fn signer(repo: &Repo) -> Result<PathBuf> {
    let mut git = repo.command();
    git.args([
        "config",
        "--null",
        "--get-regexp",
        r"^gpg\.(program|openpgp\.program)$",
    ]);
    let output = execute(git, &[1], None)?;
    if output.truncated {
        return Err("tooMuchData".into());
    }
    let program = output
        .bytes
        .split(|&b| b == 0)
        .filter_map(|record| record.splitn(2, |&b| b == b'\n').nth(1))
        .next_back()
        .filter(|program| !program.is_empty())
        .unwrap_or(b"gpg");
    let program = PathBuf::from(bytes_to_os(program)?);
    if program.as_os_str().as_encoded_bytes().contains(&b'/') {
        return Ok(repo.root().join(program));
    }
    #[cfg(target_os = "macos")]
    let path = super::process::mac_git_path();
    #[cfg(not(target_os = "macos"))]
    let path = env::var_os("PATH").unwrap_or_default();
    std::iter::once(PathBuf::from(repo.text(["--exec-path"])?))
        .chain(env::split_paths(&path))
        .map(|dir| repo.root().join(dir).join(&program))
        .find(|path| {
            fs::metadata(path)
                .is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
        })
        .ok_or("gpgSignerMissing".into())
}

fn quote(value: &[u8]) -> Vec<u8> {
    let mut quoted = vec![b'\''];
    for &byte in value {
        if byte == b'\'' {
            quoted.extend_from_slice(b"'\\''");
        } else {
            quoted.push(byte);
        }
    }
    quoted.push(b'\'');
    quoted
}

fn signing_directory(parent: Option<&Path>) -> Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder
        .prefix("diffinch-signing-")
        .permissions(fs::Permissions::from_mode(0o700));
    let directory = match parent {
        Some(parent) => builder.tempdir_in(parent),
        None => builder.tempdir(),
    }
    .map_err(io_error)?;
    let wrapper = directory.path().join("sign");
    fs::write(&wrapper, b"#!/bin/sh\nexit 1\n").map_err(io_error)?;
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).map_err(io_error)?;
    let name = std::ffi::CString::new(wrapper.as_os_str().as_encoded_bytes())
        .map_err(|_| "invalidGitPath")?;
    if unsafe { libc::access(name.as_ptr(), libc::X_OK) } != 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(directory)
}

impl Signing {
    pub(super) fn configure(repo: &Repo, git: &mut Command) -> Result<Self> {
        let directory =
            signing_directory(None).or_else(|_| signing_directory(Some(&repo.git_dir()?)))?;
        let (server, client) = UnixStream::pair().map_err(io_error)?;
        let fd = client.as_raw_fd();
        let mut script = b"#!/bin/sh\numask 077\ndirectory=".to_vec();
        script.extend(quote(directory.path().as_os_str().as_encoded_bytes()));
        script.extend_from_slice(
            br#"
cat > "$directory/payload" || exit 1
printf '%s\000' "$@" > "$directory/arguments" || exit 1
printf 'ready\n' >&3 || exit 1
IFS= read -r result <&3 || exit 1
[ "$result" = signed ] || exit 1
cat "$directory/signature" || exit 1
printf '[GNUPG:] SIG_CREATED \n' >&2
"#,
        );
        let wrapper = directory.path().join("sign");
        fs::write(&wrapper, script).map_err(io_error)?;
        fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).map_err(io_error)?;
        let mut config = b"gpg.openpgp.program=".to_vec();
        config.extend_from_slice(wrapper.as_os_str().as_encoded_bytes());
        git.arg("-c").arg(bytes_to_os(&config)?);
        // SAFETY: dup2/fcntl are async-signal-safe; client stays alive until the
        // Git child exits. Only that child receives the relay descriptor at 3.
        unsafe {
            git.pre_exec(move || {
                if libc::dup2(fd, 3) == -1 || libc::fcntl(3, libc::F_SETFD, 0) == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        Ok(Self {
            directory,
            _client: client,
            server,
            program: signer(repo)?,
            root: repo.root().to_owned(),
        })
    }

    pub(super) fn execute(
        self,
        git: Command,
        message: &[u8],
        prompt: &SigningPromptHandler<'_>,
    ) -> Result<()> {
        let stopped = Cancellation::default();
        thread::scope(|scope| {
            let signing = scope.spawn(|| self.serve(prompt, &stopped));
            let result = execute(git, &[], Some(message)).map(|_| ());
            // A rejected hook or cancelled Git may never invoke the relay. Wake
            // both a socket reader and a dialog waiter before joining the worker.
            stopped.cancel();
            let _ = self.server.shutdown(Shutdown::Both);
            let signed = signing.join().expect("signing worker");
            if result.is_ok()
                || result
                    .as_ref()
                    .is_err_and(|error| error.key == "transferCancelled")
            {
                result
            } else {
                signed.and(result)
            }
        })
    }

    fn read_file(&self, name: &str) -> Result<Vec<u8>> {
        let output = read_output(
            fs::File::open(self.directory.path().join(name)).map_err(io_error)?,
            OUTPUT_LIMIT,
        )
        .map_err(io_error)?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        Ok(output.bytes)
    }

    fn serve(&self, prompt: &SigningPromptHandler<'_>, stopped: &Cancellation) -> Result<()> {
        let mut ready = [0; 6];
        if (&self.server).read_exact(&mut ready).is_err() {
            return Ok(());
        }
        if &ready != b"ready\n" {
            return Err("gpgSigningFailed".into());
        }
        let result = (|| {
            let payload = self.read_file("payload")?;
            let arguments = self.read_file("arguments")?;
            let args = arguments
                .strip_suffix(&[0])
                .unwrap_or(&arguments)
                .split(|&b| b == 0)
                .map(bytes_to_os)
                .collect::<Result<Vec<_>>>()?;
            let mut retry = false;
            loop {
                if stopped.is_cancelled() {
                    return Err("transferCancelled".into());
                }
                match self.sign_once(&payload, &args, retry, prompt, stopped)? {
                    Some(signature) => {
                        fs::write(self.directory.path().join("signature"), signature)
                            .map_err(io_error)?;
                        return Ok(());
                    }
                    None => retry = true,
                }
            }
        })();
        let _ = (&self.server).write_all(if result.is_ok() {
            b"signed\n"
        } else {
            b"failed\n"
        });
        result
    }

    fn sign_once(
        &self,
        payload: &[u8],
        args: &[std::ffi::OsString],
        retry: bool,
        prompt: &SigningPromptHandler<'_>,
        stopped: &Cancellation,
    ) -> Result<Option<Vec<u8>>> {
        let (input, mut answer) = io::pipe().map_err(io_error)?;
        let fd = input.as_raw_fd();
        let mut command = Command::new(&self.program);
        command
            .current_dir(&self.root)
            .env("LC_ALL", "C")
            .args(args)
            .args([
                "--batch",
                "--pinentry-mode",
                "loopback",
                "--status-fd",
                "2",
                "--command-fd",
            ])
            .arg(fd.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        #[cfg(target_os = "macos")]
        command.env("PATH", super::process::mac_git_path());
        // SAFETY: fcntl is async-signal-safe; input lives through spawn. No other
        // process receives this descriptor or the passphrase written into it.
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        let mut child = command
            .spawn()
            .map_err(|error| GitError::new("gpgSigningFailed", error))?;
        drop(input);
        let stdout = child.stdout.take().expect("signer stdout");
        let stderr = child.stderr.take().expect("signer stderr");
        let mut stdin = child.stdin.take().expect("signer stdin");
        let mut interaction_error = None;
        let outcome = supervise(&mut child, Some(stopped), |_| {
            thread::scope(|scope| {
                let output =
                    scope.spawn(move || read_output(stdout, OUTPUT_LIMIT).map_err(io_error));
                let write = scope.spawn(move || stdin.write_all(payload));
                let details = match read_status(stderr, &mut answer, retry, prompt, stopped) {
                    Ok(details) => details,
                    Err(error) => {
                        interaction_error = Some(error);
                        stopped.cancel();
                        Status::default()
                    }
                };
                let signature = output.join().expect("signature reader")?;
                let _ = write.join().expect("signer input");
                Ok((signature, details))
            })
        });
        if let Some(error) = interaction_error {
            return Err(error);
        }
        let (status, (signature, details)) = outcome?;
        if status.success()
            && details.created
            && !signature.truncated
            && !signature.bytes.is_empty()
        {
            return Ok(Some(signature.bytes));
        }
        if !status.success() && details.bad_passphrase && details.prompted {
            return Ok(None);
        }
        Err(GitError::new("gpgSigningFailed", details.message))
    }
}

#[derive(Default)]
struct Status {
    created: bool,
    bad_passphrase: bool,
    prompted: bool,
    message: String,
}

fn read_status(
    reader: impl Read,
    answer: &mut impl Write,
    retry: bool,
    prompt: &SigningPromptHandler<'_>,
    stopped: &Cancellation,
) -> Result<Status> {
    let mut reader = BufReader::new(reader);
    let mut status = Status::default();
    let mut secrets = Vec::new();
    loop {
        let mut line = Vec::new();
        let count = reader
            .by_ref()
            .take(OUTPUT_LIMIT as u64 + 1)
            .read_until(b'\n', &mut line)
            .map_err(io_error)?;
        if count == 0 {
            break;
        }
        if count > OUTPUT_LIMIT {
            return Err("tooMuchData".into());
        }
        let text = String::from_utf8_lossy(&line);
        if status.message.len() + text.len() <= OUTPUT_LIMIT {
            status.message.push_str(&text);
        }
        if let Some(event) = text.trim_end().strip_prefix("[GNUPG:] ") {
            let fields: Vec<_> = event.split_whitespace().collect();
            match fields.as_slice() {
                ["GET_HIDDEN", "passphrase.enter"] => {
                    let secret = prompt(retry, stopped)?.ok_or("transferCancelled")?;
                    if secret.len() > 4096 || secret.contains(['\n', '\r', '\0']) {
                        return Err("invalidSigningPassphrase".into());
                    }
                    status.prompted = true;
                    answer.write_all(secret.as_bytes()).map_err(io_error)?;
                    answer.write_all(b"\n").map_err(io_error)?;
                    secrets.push(secret);
                }
                ["GET_HIDDEN" | "GET_LINE" | "GET_BOOL", ..] => {
                    return Err("gpgUnsupportedPrompt".into())
                }
                ["SIG_CREATED", ..] => status.created = true,
                ["BAD_PASSPHRASE" | "MISSING_PASSPHRASE", ..] => status.bad_passphrase = true,
                ["FAILURE", "sign", code] => {
                    // Strip libgpg-error's source bits. Retry BAD_PASSPHRASE (11)
                    // and NO_PASSPHRASE (177), including an empty submitted field.
                    status.bad_passphrase |= code
                        .parse::<u32>()
                        .is_ok_and(|code| matches!(code & 0xffff, 11 | 177));
                }
                _ => {}
            }
        }
    }
    for secret in secrets {
        if !secret.is_empty() {
            status.message = status.message.replace(&secret, "[redacted]");
        }
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::super::{
        tests::{commit_file, repo},
        with_operation, Action,
    };
    use super::*;
    use std::{
        sync::{mpsc, Arc, Mutex},
        time::{Duration, Instant},
    };

    #[test]
    fn empty_signer_settings_use_the_default_program() {
        let (_dir, repo) = repo();
        repo.run(["config", "--local", "gpg.program", "gpg"])
            .unwrap();
        let Ok(expected) = signer(&repo) else {
            return;
        };
        repo.run(["config", "--local", "gpg.program", ""]).unwrap();
        assert_eq!(signer(&repo).unwrap(), expected);
        repo.run(["config", "--local", "gpg.openpgp.program", ""])
            .unwrap();
        assert_eq!(signer(&repo).unwrap(), expected);
    }

    fn commit() -> Action {
        Action::Commit {
            summary: "Signed change".into(),
            description: "A body".into(),
            sign: true,
            amend: None,
        }
    }

    fn script(path: &std::path::Path, body: &str) {
        fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }

    fn setup_signer(repo: &Repo, body: &str) {
        let path = repo.git_dir().unwrap().join("signer's $(touch owned) tool");
        script(&path, body);
        repo.run(["config", "gpg.format", "openpgp"]).unwrap();
        repo.run(["config", "gpg.program", "must-not-run"]).unwrap();
        repo.run(["config", "gpg.openpgp.program", path.to_str().unwrap()])
            .unwrap();
    }

    const PROMPT: &str = r#"
cat >/dev/null
for fd; do :; done
printf '[GNUPG:] GET_HIDDEN passphrase.enter\n' >&2
eval "IFS= read -r secret <&$fd"
"#;

    #[test]
    fn relays_only_signer_prompts_and_redacts_secrets_without_changing_git_config() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes.txt", "before", "Initial");
        fs::write(dir.path().join("notes.txt"), "after").unwrap();
        repo.action(Action::StageAll).unwrap();
        setup_signer(
            &repo,
            &format!("{PROMPT}\nprintf '%s\\n' \"$secret\" >&2\nexit 1"),
        );
        let config = fs::read(repo.git_dir().unwrap().join("config")).unwrap();
        let tree = repo.text(["write-tree"]).unwrap();
        let mut git = repo.command();
        let relay = Signing::configure(&repo, &mut git).unwrap();
        assert_eq!(
            fs::metadata(relay.directory.path())
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        assert!(git.get_envs().all(|(_, value)| !value
            .is_some_and(|value| value.to_string_lossy().contains("disposable $secret"))));
        let relay_path = relay.directory.path().to_owned();
        drop(relay);
        assert!(!relay_path.exists());
        let error = repo
            .action_with_signing(commit(), &|retry, _| {
                assert!(!retry);
                Ok(Some("disposable $secret".into()))
            })
            .unwrap_err();
        assert_eq!(error.key, "gpgSigningFailed");
        assert!(error.detail.as_ref().unwrap().contains("[redacted]"));
        assert!(!error.detail.unwrap().contains("disposable $secret"));
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(repo.text(["write-tree"]).unwrap(), tree);
        assert_eq!(
            fs::read(repo.git_dir().unwrap().join("config")).unwrap(),
            config
        );
        assert!(!dir.path().join("owned").exists());
    }

    #[test]
    fn a_rejected_hook_does_not_request_a_passphrase_or_leave_a_worker_waiting() {
        let (dir, repo) = repo();
        fs::write(dir.path().join("notes.txt"), "staged").unwrap();
        repo.action(Action::StageAll).unwrap();
        setup_signer(&repo, PROMPT);
        let hooks = repo.git_dir().unwrap().join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        script(&hooks.join("pre-commit"), "echo rejected >&2; exit 1");
        repo.run(["config", "core.hooksPath", hooks.to_str().unwrap()])
            .unwrap();
        let start = Instant::now();
        let error = repo
            .action_with_signing(commit(), &|_, _| panic!("hook must run first"))
            .unwrap_err();
        assert_eq!(error.key, "gitOutput");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn cancellation_wakes_a_pending_dialog_and_preserves_staged_work() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes.txt", "before", "Initial");
        fs::write(dir.path().join("notes.txt"), "after").unwrap();
        repo.action(Action::StageAll).unwrap();
        setup_signer(&repo, PROMPT);
        let tree = repo.text(["write-tree"]).unwrap();
        let cancelled = Arc::new(Cancellation::default());
        let cancel = cancelled.clone();
        let (opened, wait) = mpsc::channel();
        let trigger = thread::spawn(move || {
            wait.recv_timeout(Duration::from_secs(10)).unwrap();
            cancel.cancel();
        });
        let start = Instant::now();
        let error = with_operation(
            cancelled,
            |_| {},
            || {
                repo.action_with_signing(commit(), &|_, stopped| {
                    let (wake, receive) = mpsc::channel();
                    let wake = Arc::new(wake);
                    stopped.wake_on_cancel(&wake);
                    opened.send(()).unwrap();
                    receive.recv_timeout(Duration::from_secs(10)).unwrap();
                    Ok(None)
                })
            },
        )
        .unwrap_err();
        trigger.join().unwrap();
        assert_eq!(error.key, "operationInterrupted");
        assert!(start.elapsed() < Duration::from_secs(5));
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(repo.text(["write-tree"]).unwrap(), tree);
    }

    #[test]
    fn rejects_unsupported_prompts_and_invalid_input_without_retrying_the_commit() {
        let (dir, repo) = repo();
        fs::write(dir.path().join("notes.txt"), "staged").unwrap();
        repo.action(Action::StageAll).unwrap();
        for secret in ["two\nlines".into(), "nul\0".into(), "x".repeat(4097)] {
            setup_signer(&repo, PROMPT);
            let error = repo
                .action_with_signing(commit(), &|_, _| Ok(Some(secret.clone())))
                .unwrap_err();
            assert_eq!(error.key, "invalidSigningPassphrase");
        }
        setup_signer(&repo, "echo '[GNUPG:] GET_BOOL unexpected' >&2; sleep 30");
        let error = repo
            .action_with_signing(commit(), &|_, _| panic!("unsupported prompt"))
            .unwrap_err();
        assert_eq!(error.key, "gpgUnsupportedPrompt");
        assert!(repo.status().unwrap().head.is_none());
    }

    #[test]
    fn prompts_only_for_locked_keys_retries_in_place_and_verifies_the_commit() {
        if Command::new("gpg")
            .arg("--version")
            .output()
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        {
            eprintln!("Skipping protected-key signing check because GnuPG is unavailable");
            return;
        }
        let (dir, repo) = repo();
        let keyring = tempfile::Builder::new()
            .prefix("df-gpg-")
            .tempdir_in("/tmp")
            .unwrap();
        let home = keyring.path();
        fs::set_permissions(home, fs::Permissions::from_mode(0o700)).unwrap();
        let config = b"pinentry-program /nonexistent/diffinch-test-pinentry\n";
        fs::write(home.join("gpg-agent.conf"), config).unwrap();
        struct StopAgent(PathBuf);
        impl Drop for StopAgent {
            fn drop(&mut self) {
                let _ = Command::new("gpgconf")
                    .arg("--homedir")
                    .arg(&self.0)
                    .args(["--kill", "all"])
                    .output();
            }
        }
        let _agent = StopAgent(home.to_owned());
        let program = repo.git_dir().unwrap().join("test-gpg");
        script(
            &program,
            &format!("exec gpg --homedir '{}' \"$@\"", home.display()),
        );
        for (identity, passphrase) in [
            (
                "Locked <locked@example.invalid>",
                b"disposable-passphrase\n".as_slice(),
            ),
            ("Unprotected <open@example.invalid>", b"\n".as_slice()),
        ] {
            let mut generate = Command::new(&program);
            generate.args([
                "--batch",
                "--pinentry-mode",
                "loopback",
                "--passphrase-fd",
                "0",
                "--quick-generate-key",
                identity,
                "ed25519",
                "sign",
                "1d",
            ]);
            execute(generate, &[], Some(passphrase)).unwrap();
        }
        repo.run(["config", "gpg.format", "openpgp"]).unwrap();
        repo.run(["config", "gpg.openpgp.program", program.to_str().unwrap()])
            .unwrap();
        repo.run(["config", "user.signingkey", "locked@example.invalid"])
            .unwrap();
        fs::write(dir.path().join("notes.txt"), "signed").unwrap();
        repo.action(Action::StageAll).unwrap();
        let hooks = repo.git_dir().unwrap().join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        script(&hooks.join("pre-commit"), "printf x >> .git/hook-runs");
        repo.run(["config", "core.hooksPath", hooks.to_str().unwrap()])
            .unwrap();
        let mut stop = Command::new("gpgconf");
        stop.arg("--homedir")
            .arg(home)
            .args(["--kill", "gpg-agent"]);
        execute(stop, &[], None).unwrap();
        let requests = Mutex::new(Vec::new());
        repo.action_with_signing(commit(), &|retry, _| {
            let mut requests = requests.lock().unwrap();
            requests.push(retry);
            Ok(Some(
                match requests.len() {
                    1 => "",
                    2 => "wrong-passphrase",
                    3 => "disposable-passphrase",
                    _ => panic!("correct passphrase must finish signing"),
                }
                .into(),
            ))
        })
        .unwrap();
        assert_eq!(*requests.lock().unwrap(), [false, true, true]);
        assert_eq!(
            fs::read(repo.git_dir().unwrap().join("hook-runs")).unwrap(),
            b"x"
        );
        repo.run(["verify-commit", "HEAD"]).unwrap();
        for unprotected in [false, true] {
            if unprotected {
                repo.run(["config", "user.signingkey", "open@example.invalid"])
                    .unwrap();
            }
            let status = repo.status().unwrap();
            repo.action_with_signing(
                Action::Commit {
                    summary: "Amended signed change".into(),
                    description: String::new(),
                    sign: true,
                    amend: Some(super::super::model::HeadTarget {
                        branch: status.branch,
                        head: status.head,
                    }),
                },
                &|_, _| panic!("cached and unprotected keys must not prompt"),
            )
            .unwrap();
            repo.run(["verify-commit", "HEAD"]).unwrap();
        }
        assert_eq!(fs::read(home.join("gpg-agent.conf")).unwrap(), config);
    }
}
