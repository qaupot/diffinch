use super::{
    bytes_to_os,
    model::{PushLease, RemoteRef, RemoteRefKind, RemoteRefs, Status},
    process::{execute, Output},
    refs::{reference_text, validate_oid},
    string, trim_line, GitError, Repo, Result,
};
use std::{
    collections::hash_map::DefaultHasher,
    ffi::OsString,
    hash::{BuildHasher, Hash, Hasher, RandomState},
    process::Command,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReviewedOperation {
    List,
    Delete,
    ForcePush,
}

struct ReviewedCommand {
    git: Command,
    destination: String,
    _hooks: Option<tempfile::TempDir>,
}

impl ReviewedCommand {
    fn execute(self) -> Result<Output> {
        execute(self.git, &[], None)
    }
}

struct PushPlan {
    lease: PushLease,
    url: String,
    tracking: String,
}

impl Repo {
    pub(super) fn push_lease(&self, status: &Status) -> Result<Option<PushLease>> {
        Ok(self.push_plan(status)?.map(|plan| plan.lease))
    }

    fn push_plan(&self, status: &Status) -> Result<Option<PushPlan>> {
        let (Some(branch), Some(head), Some(_)) = (&status.branch, &status.head, &status.upstream)
        else {
            return Ok(None);
        };
        let upstream = self.ref_text([
            "for-each-ref",
            "--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)",
            &format!("refs/heads/{branch}"),
        ])?;
        let fields: Vec<_> = upstream.split('\t').collect();
        let [tracking, remote, target] = fields.as_slice() else {
            return Ok(None);
        };
        if !tracking.starts_with("refs/remotes/")
            || remote.is_empty()
            || *remote == "."
            || !target.starts_with("refs/heads/")
        {
            return Ok(None);
        }
        let mut git = self.command();
        git.args([
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            tracking,
        ]);
        let result = execute(git, &[1], None)?;
        let expected = string(trim_line(&result.bytes));
        if validate_oid(&expected).is_err() {
            return Ok(None);
        }
        let Some(url) = self
            .single_push_url(remote)?
            .and_then(|url| String::from_utf8(url).ok())
        else {
            return Ok(None);
        };
        Ok(Some(PushPlan {
            lease: PushLease {
                branch: branch.clone(),
                head: head.clone(),
                remote: (*remote).into(),
                target: (*target).into(),
                expected,
                destination: push_destination(&url),
            },
            url,
            tracking: (*tracking).into(),
        }))
    }

    pub(super) fn force_push(&self, lease: PushLease) -> Result<()> {
        let status = self.status()?;
        let plan = self.push_plan(&status)?.ok_or("stalePushLease")?;
        if self.operation()?.is_some() || plan.lease != lease {
            return Err("stalePushLease".into());
        }
        // Use the resolved destination so a remote configuration change cannot
        // redirect the push after validation.
        let mut command =
            self.reviewed_command(&lease.remote, &plan.url, ReviewedOperation::ForcePush)?;
        command.git.args([
            "--progress",
            "--no-mirror",
            "--no-follow-tags",
            "--recurse-submodules=no",
            &format!("--force-with-lease={}:{}", lease.target, lease.expected),
            "--",
            &command.destination,
            &format!("{}:{}", lease.head, lease.target),
        ]);
        command.execute()?;
        // Refresh the named tracking ref only if it still has the reviewed tip.
        // A fetch or a hook may have updated or removed it during the push.
        let _ = self.run([
            "update-ref",
            "--no-deref",
            "-m",
            "update by push",
            &plan.tracking,
            &lease.head,
            &lease.expected,
        ]);
        Ok(())
    }

    fn remote_config_values(&self, remote: &str, key: &str) -> Result<Vec<OsString>> {
        let mut git = self.command();
        git.args([
            "config",
            "--null",
            "--get-all",
            &format!("remote.{remote}.{key}"),
        ]);
        let output = execute(git, &[1], None)?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        // These values control transport commands and refspecs. Preserve their
        // bytes when forwarding them to Git, never their lossy display text.
        output
            .bytes
            .split_inclusive(|byte| *byte == 0)
            .map(|value| bytes_to_os(value.strip_suffix(&[0]).unwrap_or(value)))
            .collect()
    }

    // get-url already applied Git's rewrite rules. Hand Git a fresh token so
    // it expands to exactly the reviewed endpoint once, even with chained rules.
    fn reviewed_command(
        &self,
        remote: &str,
        url: &str,
        operation: ReviewedOperation,
    ) -> Result<ReviewedCommand> {
        let alias = format!("diffinch-{:016x}", RandomState::new().hash_one(url));
        let token = format!("{alias}:");
        let key = if operation == ReviewedOperation::List {
            "url"
        } else {
            "pushurl"
        };
        let subcommand = if operation == ReviewedOperation::List {
            "ls-remote"
        } else {
            "push"
        };
        let configure = |name: &str, reset: bool| {
            let mut git = self.command();
            git.env("DIFFINCH_REVIEWED_REMOTE", &token).arg(format!(
                "--config-env=url.{url}.insteadOf=DIFFINCH_REVIEWED_REMOTE"
            ));
            let pinned = format!("--config-env=remote.{name}.{key}=DIFFINCH_REVIEWED_REMOTE");
            if reset {
                // Include a previous value so the probe also tests replacement
                // when the original remote had no explicit pushurl.
                git.arg(&pinned).env("DIFFINCH_EMPTY_URL", "").arg(format!(
                    "--config-env=remote.{name}.{key}=DIFFINCH_EMPTY_URL"
                ));
            }
            git.arg(pinned);
            git
        };
        // Keep the original remote name, hooks, and transport configuration
        // when Git supports replacing its URL list. Older Git appends values.
        // A force push updates its tracking ref separately with compare-and-swap.
        if operation != ReviewedOperation::ForcePush {
            let mut probe = configure(remote, true);
            probe.args(["remote", "get-url"]);
            if operation == ReviewedOperation::Delete {
                probe.arg("--push");
            }
            probe.args(["--all", "--", remote]);
            let output = execute(probe, &[], None)?;
            let resolved = output.bytes.strip_suffix(b"\n").unwrap_or(&output.bytes);
            if !output.truncated && resolved == url.as_bytes() {
                let mut git = configure(remote, true);
                git.arg(subcommand);
                return Ok(ReviewedCommand {
                    git,
                    destination: remote.into(),
                    _hooks: None,
                });
            }
        }

        let mut git = configure(&alias, false);
        if key == "pushurl" {
            git.args(["-c", &format!("remote.{alias}.url={token}")]);
        }
        for field in [
            "proxy",
            "proxyAuthMethod",
            "receivepack",
            "uploadpack",
            "vcs",
            "fetch",
        ] {
            if field == "fetch" && operation != ReviewedOperation::Delete {
                continue;
            }
            for value in self.remote_config_values(remote, field)? {
                let mut setting = OsString::from(format!("remote.{alias}.{field}="));
                setting.push(value);
                git.arg("-c").arg(setting);
            }
        }
        let hooks = if operation == ReviewedOperation::List {
            None
        } else {
            Some(self.pinned_push_hooks(&mut git, remote, &alias)?)
        };
        git.arg(subcommand);
        Ok(ReviewedCommand {
            git,
            destination: alias,
            _hooks: hooks,
        })
    }

    pub(super) fn tracked_remote(&self, remote: &str) -> Result<()> {
        if self
            .ref_text(["remote"])?
            .lines()
            .any(|name| name == remote)
        {
            Ok(())
        } else {
            Err(GitError::new("missingRemote", remote))
        }
    }

    pub(super) fn remote_push_url(&self, remote: &str) -> Result<String> {
        let url = self
            .single_push_url(remote)?
            .ok_or("multiplePushDestinations")?;
        String::from_utf8(url).map_err(|_| "pathEncoding".into())
    }

    fn single_push_url(&self, remote: &str) -> Result<Option<Vec<u8>>> {
        self.tracked_remote(remote)?;
        let output = self.run(["remote", "get-url", "--push", "--all", "--", remote])?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        // Git writes binary stdout on Windows as well. Only its final LF is
        // a separator; stripping a URL's own CR would change its identity.
        let urls = output.bytes.strip_suffix(b"\n").unwrap_or(&output.bytes);
        Ok((!urls.is_empty() && !urls.contains(&b'\n')).then(|| urls.to_vec()))
    }

    pub fn remote_refs(&self, remote: &str, kind: RemoteRefKind) -> Result<RemoteRefs> {
        let url = self.remote_push_url(remote)?;
        let mut command = self.reviewed_command(remote, &url, ReviewedOperation::List)?;
        command.git.args([
            "--refs",
            "--",
            &command.destination,
            &format!("{}*", kind.prefix()),
        ]);
        let output = command.execute()?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        let refs = reference_text(&output.bytes)?
            .lines()
            .filter_map(|line| {
                let (tip, reference) = line.split_once('\t')?;
                let name = reference.strip_prefix(kind.prefix())?;
                Some(RemoteRef {
                    name: name.to_owned(),
                    tip: tip.to_owned(),
                })
            })
            .collect();
        Ok(RemoteRefs {
            destination: push_destination(&url),
            url: redact_remote(&url),
            refs,
        })
    }

    pub(super) fn delete_remote_ref(
        &self,
        remote: &str,
        kind: RemoteRefKind,
        name: &str,
        tip: &str,
        destination: &str,
    ) -> Result<()> {
        self.check_ref(kind.prefix(), name)?;
        validate_oid(tip)?;
        let url = self.remote_push_url(remote)?;
        if push_destination(&url) != destination {
            return Err("stalePushDestination".into());
        }
        let reference = format!("{}{name}", kind.prefix());
        let mut command = self.reviewed_command(remote, &url, ReviewedOperation::Delete)?;
        command.git.args([
            "--progress",
            "--no-mirror",
            "--no-follow-tags",
            "--recurse-submodules=no",
            &format!("--force-with-lease={reference}:{tip}"),
            "--",
            &command.destination,
            &format!(":{reference}"),
        ]);
        command.execute()?;
        Ok(())
    }
}

/// Sanitize URLs before they cross the IPC boundary or enter display strings.
pub(super) fn redact_remote(raw: &str) -> String {
    if let Ok(mut url) = tauri::Url::parse(raw) {
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);
        return url.to_string();
    }
    // Preserve SCP-style SSH destinations and local paths. For malformed URLs,
    // also strip likely credentials instead of falling back to the original text.
    let raw = raw.split(['?', '#']).next().unwrap_or(raw);
    if let Some((scheme, rest)) = raw.split_once("://") {
        let authority = rest.split('/').next().unwrap_or(rest);
        if let Some((_, address)) = authority.rsplit_once('@') {
            return format!("{scheme}://{address}{}", &rest[authority.len()..]);
        }
    }
    raw.into()
}

/// Git diagnostics can quote malformed URLs (including spaces), or print
/// unquoted URLs. Sanitize each destination while retaining the surrounding error.
pub(super) fn redact_git_output(message: &str) -> String {
    let mut output = String::with_capacity(message.len());
    let mut remaining = message;
    while let Some(marker) = remaining.find("://") {
        let start = remaining[..marker]
            .rfind(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '+' | '-' | '.'))
            .map_or(0, |index| {
                index + remaining[index..].chars().next().unwrap().len_utf8()
            });
        if !remaining[start..marker].starts_with(|c: char| c.is_ascii_alphabetic()) {
            output.push_str(&remaining[..marker + 3]);
            remaining = &remaining[marker + 3..];
            continue;
        }
        let quote = remaining[..start]
            .chars()
            .next_back()
            .filter(|c| matches!(c, '\'' | '"'));
        let end = remaining[marker + 3..]
            .char_indices()
            .find_map(|(offset, c)| {
                let index = marker + 3 + offset;
                let boundary = if let Some(quote) = quote {
                    c == '\n'
                        || c == '\r'
                        || c == quote
                            && remaining[index + c.len_utf8()..]
                                .chars()
                                .next()
                                .is_none_or(|next| {
                                    next.is_whitespace()
                                        || matches!(next, ':' | ',' | ';' | ')' | ']')
                                })
                } else {
                    c.is_whitespace() || matches!(c, '<' | '>')
                };
                boundary.then_some(index)
            })
            .unwrap_or(remaining.len());
        output.push_str(&remaining[..start]);
        output.push_str(&redact_remote(&remaining[start..end]));
        remaining = &remaining[end..];
    }
    output.push_str(remaining);
    output
}

pub(super) fn push_destination(url: &str) -> String {
    let mut hasher = DefaultHasher::new();
    url.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::{model::Action, tests::repo};

    #[test]
    fn listing_and_deletion_use_the_reviewed_endpoint_after_rewrites_or_retargeting() {
        use crate::git::tests::{bare_remote, commit_file};
        let (_dir, repo) = repo();
        let reviewed = bare_remote();
        let other = bare_remote();
        let reviewed_url = reviewed.path().to_str().unwrap();
        let other_url = other.path().to_str().unwrap();
        let tip = commit_file(&repo, "notes", "base", "Base");
        let remote = "review=origin";
        for url in [reviewed_url, other_url] {
            repo.run(["push", url, "HEAD:refs/tags/shared"]).unwrap();
        }
        repo.run(["push", other_url, "HEAD:refs/tags/other"])
            .unwrap();
        repo.run(["remote", "add", remote, "reviewed:"]).unwrap();
        repo.run([
            "config",
            &format!("url.{reviewed_url}.insteadOf"),
            "reviewed:",
        ])
        .unwrap();
        repo.run([
            "config",
            &format!("url.{other_url}.insteadOf"),
            reviewed_url,
        ])
        .unwrap();
        let listed = repo.remote_refs(remote, RemoteRefKind::Tag).unwrap();
        assert_eq!(listed.refs.len(), 1);
        assert_eq!(listed.refs[0].name, "shared");
        assert_eq!(listed.url, reviewed_url);

        let mut command = repo
            .reviewed_command(remote, reviewed_url, ReviewedOperation::Delete)
            .unwrap();
        repo.run(["remote", "set-url", "--push", remote, other_url])
            .unwrap();
        command.git.args([
            &format!("--force-with-lease=refs/tags/shared:{tip}"),
            "--",
            &command.destination,
            ":refs/tags/shared",
        ]);
        command.execute().unwrap();
        assert!(repo
            .run([
                "-C",
                reviewed_url,
                "show-ref",
                "--verify",
                "refs/tags/shared"
            ])
            .is_err());
        assert_eq!(
            repo.text(["-C", other_url, "rev-parse", "refs/tags/shared"])
                .unwrap(),
            tip
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_unrepresentable_push_url_never_becomes_a_different_reviewed_destination() {
        use crate::git::tests::{bare_remote, commit_file};
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        let (_dir, repo) = repo();
        let remote = bare_remote();
        commit_file(&repo, "notes", "base", "Base");
        repo.run(["remote", "add", "origin", remote.path().to_str().unwrap()])
            .unwrap();
        repo.run(["push", "-u", "origin", "HEAD:main"]).unwrap();
        repo.run([
            OsStr::new("config"),
            OsStr::new("remote.origin.pushurl"),
            OsStr::from_bytes(b"example-\xff"),
        ])
        .unwrap();
        assert!(repo.snapshot().unwrap().push_lease.is_none());
        assert!(repo
            .remote_refs("origin", RemoteRefKind::Tag)
            .is_err_and(|error| error.key == "pathEncoding"));
    }

    #[test]
    fn terminal_carriage_returns_cannot_alias_a_reviewed_push_destination() {
        use crate::git::tests::{bare_remote, commit_file};
        use std::fs;

        for source in ["url", "pushurl", "rewrite"] {
            for suffix in ["\r", "\r\r"] {
                let (dir, repo) = repo();
                let remote = bare_remote();
                let url = remote.path().to_str().unwrap();
                let initial = commit_file(&repo, "notes", "Initial", "Initial");
                repo.run(["remote", "add", "origin", url]).unwrap();
                repo.run(["push", "--set-upstream", "origin", "HEAD:refs/heads/main"])
                    .unwrap();
                repo.run(["push", "origin", "HEAD:refs/tags/reviewed"])
                    .unwrap();
                commit_file(&repo, "notes", "Unpublished", "Unpublished");
                let lease = repo.snapshot().unwrap().push_lease.unwrap();
                let listed = repo.remote_refs("origin", RemoteRefKind::Tag).unwrap();
                let changed = format!("{url}{suffix}");
                if source == "rewrite" {
                    repo.run(["remote", "set-url", "origin", "reviewed:"])
                        .unwrap();
                    repo.run(["config", &format!("url.{changed}.insteadOf"), "reviewed:"])
                        .unwrap();
                } else {
                    repo.run(["config", &format!("remote.origin.{source}"), &changed])
                        .unwrap();
                }
                let git_dir = repo.git_dir().unwrap();
                let config = fs::read(git_dir.join("config")).unwrap();
                let index = fs::read(git_dir.join("index")).unwrap();
                let work = fs::read(dir.path().join("notes")).unwrap();

                // Git emits LF even on Windows. A preceding CR belongs to the
                // destination, not a platform-specific output terminator.
                assert_eq!(
                    repo.run(["remote", "get-url", "--push", "--all", "origin"])
                        .unwrap()
                        .bytes,
                    format!("{changed}\n").as_bytes(),
                );
                assert_eq!(repo.remote_push_url("origin").unwrap(), changed);
                let next = repo.snapshot().unwrap().push_lease.unwrap();
                assert_eq!(next.destination, push_destination(&changed));
                assert_ne!(next.destination, lease.destination);
                assert!(repo
                    .force_push(lease)
                    .is_err_and(|error| error.key == "stalePushLease"));
                assert!(repo
                    .delete_remote_ref(
                        "origin",
                        RemoteRefKind::Tag,
                        "reviewed",
                        &initial,
                        &listed.destination,
                    )
                    .is_err_and(|error| error.key == "stalePushDestination"));

                assert_eq!(fs::read(git_dir.join("config")).unwrap(), config);
                assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
                assert_eq!(fs::read(dir.path().join("notes")).unwrap(), work);
                for reference in ["refs/heads/main", "refs/tags/reviewed"] {
                    assert_eq!(
                        repo.text(["-C", url, "rev-parse", reference]).unwrap(),
                        initial,
                    );
                }
                assert_eq!(
                    repo.text(["rev-parse", "refs/remotes/origin/main"])
                        .unwrap(),
                    initial,
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn pinned_push_keeps_receive_command_bytes_without_lossy_substitution() {
        use crate::git::tests::{bare_remote, commit_file};
        use std::{
            ffi::{OsStr, OsString},
            fs,
            os::unix::{ffi::OsStrExt, fs::PermissionsExt},
        };

        let (dir, repo) = repo();
        let remote = bare_remote();
        let url = remote.path().to_str().unwrap();
        commit_file(&repo, "notes", "Initial", "Initial");
        repo.run(["remote", "add", "origin", url]).unwrap();
        repo.run(["push", "--set-upstream", "origin", "HEAD:refs/heads/main"])
            .unwrap();
        let git_dir = repo.git_dir().unwrap();
        let receiver = git_dir.join("test receiver");
        fs::write(
            &receiver,
            "#!/bin/sh\nprintf '%s\\n' \"$1\" >> .git/receiver-calls\nshift\nexec git receive-pack \"$@\"\n",
        )
        .unwrap();
        fs::set_permissions(&receiver, fs::Permissions::from_mode(0o755)).unwrap();

        let mut calls = Vec::new();
        for (index, value) in [b"receiver \xff".as_slice(), "receiver \u{fffd}".as_bytes()]
            .into_iter()
            .enumerate()
        {
            let mut command = OsString::from("'");
            command.push(&receiver);
            command.push("' '");
            command.push(OsStr::from_bytes(value));
            command.push("'");
            repo.run([
                OsStr::new("config"),
                OsStr::new("remote.origin.receivepack"),
                &command,
            ])
            .unwrap();
            let head = commit_file(&repo, "notes", &format!("Next {index}"), "Next");
            let lease = repo.snapshot().unwrap().push_lease.unwrap();
            let config = fs::read(git_dir.join("config")).unwrap();
            let index = fs::read(git_dir.join("index")).unwrap();
            let work = fs::read(dir.path().join("notes")).unwrap();

            repo.force_push(lease).unwrap();

            calls.extend_from_slice(value);
            calls.push(b'\n');
            assert_eq!(fs::read(git_dir.join("receiver-calls")).unwrap(), calls);
            assert_eq!(fs::read(git_dir.join("config")).unwrap(), config);
            assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
            assert_eq!(fs::read(dir.path().join("notes")).unwrap(), work);
            assert_eq!(
                repo.text(["ls-remote", url, "refs/heads/main"]).unwrap(),
                format!("{head}\trefs/heads/main")
            );
            assert_eq!(
                repo.text(["rev-parse", "refs/remotes/origin/main"])
                    .unwrap(),
                head
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn pinned_push_never_runs_a_lossy_alias_of_a_missing_receive_command() {
        use crate::git::tests::{bare_remote, commit_file};
        use std::{
            ffi::{OsStr, OsString},
            fs,
            os::unix::{ffi::OsStrExt, fs::PermissionsExt},
        };

        let (dir, repo) = repo();
        let remote = bare_remote();
        let url = remote.path().to_str().unwrap();
        let initial = commit_file(&repo, "notes", "Initial", "Initial");
        repo.run(["remote", "add", "origin", url]).unwrap();
        repo.run(["push", "--set-upstream", "origin", "HEAD:refs/heads/main"])
            .unwrap();
        let git_dir = repo.git_dir().unwrap();
        let missing = git_dir.join(OsStr::from_bytes(b"receive \xff"));
        let alias = git_dir.join("receive \u{fffd}");
        fs::write(
            &alias,
            "#!/bin/sh\nprintf 'unexpected\\n' > .git/receiver-calls\nexec git receive-pack \"$@\"\n",
        )
        .unwrap();
        fs::set_permissions(&alias, fs::Permissions::from_mode(0o755)).unwrap();
        let mut command = OsString::from("'");
        command.push(&missing);
        command.push("'");
        repo.run([
            OsStr::new("config"),
            OsStr::new("remote.origin.receivepack"),
            &command,
        ])
        .unwrap();
        commit_file(&repo, "notes", "Unpublished", "Unpublished");
        let lease = repo.snapshot().unwrap().push_lease.unwrap();
        let config = fs::read(git_dir.join("config")).unwrap();
        let index = fs::read(git_dir.join("index")).unwrap();
        let work = fs::read(dir.path().join("notes")).unwrap();

        assert!(repo.force_push(lease).is_err());

        assert!(!git_dir.join("receiver-calls").exists());
        assert_eq!(fs::read(git_dir.join("config")).unwrap(), config);
        assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
        assert_eq!(fs::read(dir.path().join("notes")).unwrap(), work);
        assert_eq!(
            repo.text(["ls-remote", url, "refs/heads/main"]).unwrap(),
            format!("{initial}\trefs/heads/main")
        );
        assert_eq!(
            repo.text(["rev-parse", "refs/remotes/origin/main"])
                .unwrap(),
            initial
        );
    }

    #[test]
    fn pinned_push_honors_remote_proxy_overrides_including_an_empty_proxy() {
        for use_proxy in [true, false] {
            let (_dir, repo) = repo();
            crate::git::tests::commit_file(&repo, "notes", "Base", "Base");
            let url = "http://127.0.0.1:1/repo.git";
            repo.run(["remote", "add", "origin", url]).unwrap();
            // Invalid proxy schemes fail before any connection. The direct
            // destination uses a local closed port instead of an external host.
            repo.run([
                "config",
                "http.proxy",
                "unsupported-proxy://inherited.invalid",
            ])
            .unwrap();
            let proxy = if use_proxy {
                "unsupported-proxy://selected.invalid"
            } else {
                ""
            };
            repo.run(["config", "remote.origin.proxy", proxy]).unwrap();
            let mut command = repo
                .reviewed_command("origin", url, ReviewedOperation::ForcePush)
                .unwrap();
            command.git.env("no_proxy", "").env("NO_PROXY", "").args([
                "--dry-run",
                "--",
                &command.destination,
                "HEAD:refs/heads/main",
            ]);
            let error = command.execute().err().unwrap();
            let detail = error.detail.unwrap();
            assert!(!detail.contains("inherited.invalid"), "{detail}");
            assert_eq!(detail.contains("selected.invalid"), use_proxy, "{detail}");
            if !use_proxy {
                assert!(!detail.contains("Unsupported proxy"), "{detail}");
            }
        }
    }

    #[test]
    fn redacts_urls_in_errors_without_losing_the_diagnostic() {
        for message in [
            "fatal: unable to access 'https://user:secret@example.invalid/repo?token=secret#secret': Failed to connect",
            "fatal: unable to access 'https://user:secret@bad host/repo?token=secret': URL rejected",
            "fatal: unable to access \"https://user:secret@bad host/repo?token=secret\": URL rejected",
            "fatal: unable to access 'https://host/repo?token=one'secret': URL rejected",
            "fatal: redirects from 'https://host/repo?token=secret' to 'https://user:secret@other/repo#secret' failed",
            "fatal: https://user:secret@host/repo?token=secret failed\nremote: https://host/repo#secret rejected",
        ] {
            let error = GitError::new("gitOutput", message);
            let displayed = error.detail.unwrap();
            assert!(!displayed.contains("secret"), "{displayed}");
            assert!(displayed.starts_with("fatal: "), "{displayed}");
            assert!(displayed.contains("https://"), "{displayed}");
        }
        let message = "fatal: non-fast-forward\nhint: fetch first";
        assert_eq!(redact_git_output(message), message);
        assert_eq!(
            redact_git_output(
                "fatal: unable to access 'https://host/repo?token=secret': Failed to connect"
            ),
            "fatal: unable to access 'https://host/repo': Failed to connect"
        );
    }

    #[test]
    fn malformed_remote_errors_cross_the_ipc_boundary_without_credentials() {
        let (_dir, repo) = repo();
        let error = repo
            .text([
                "ls-remote",
                "--",
                "https://user:secret@bad host/repo.git?access_token=secret",
            ])
            .unwrap_err();
        assert_eq!(error.key, "gitOutput");
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains("secret"), "{serialized}");
        assert!(serialized.contains("bad host/repo.git"), "{serialized}");
    }

    #[test]
    fn redacts_credentials_in_every_display_url() {
        for url in [
            "https://user:secret@example.invalid/repo.git?access_token=secret#secret",
            "https://example.invalid/repo.git?access_token=secret",
            "ssh://git@example.invalid/repo.git#secret",
            "https://user:secret@bad host/repo.git?access_token=secret",
        ] {
            let displayed = redact_remote(url);
            assert!(!displayed.contains("secret"), "{displayed}");
        }
        assert_eq!(
            redact_remote("git@example.invalid:owner/repo.git"),
            "git@example.invalid:owner/repo.git"
        );
        assert_eq!(redact_remote("/local/repository"), "/local/repository");
    }

    #[test]
    fn snapshots_and_credential_targets_share_url_redaction() {
        let (_dir, repo) = repo();
        repo.action(Action::AddRemote {
            name: "origin".into(),
            url: "https://user:secret@example.invalid/repo.git?access_token=secret#secret".into(),
        })
        .unwrap();
        let displayed = repo.snapshot().unwrap().remotes.remove(0).url;
        assert_eq!(displayed, "https://example.invalid/repo.git");
        let targets = serde_json::to_value(repo.credential_targets("origin").unwrap()).unwrap();
        assert_eq!(targets[0]["url"], displayed);
        assert!(!targets.to_string().contains("secret"));
    }
}
