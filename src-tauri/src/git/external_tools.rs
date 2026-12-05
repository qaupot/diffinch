use super::{file_history::validate_file_path, process::execute, GitError, Repo, Result};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[derive(Deserialize)]
pub struct EditorCommand {
    pub program: String,
    pub args: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EditorTarget {
    Path { path: String },
    Change { id: String },
}

// Ordinary short paths work with editors that do not understand the extended
// Windows namespace. Keep long/device paths intact and verify equivalent lookup.
#[cfg(windows)]
fn editor_argument(path: PathBuf) -> PathBuf {
    use std::{
        ffi::OsString,
        os::windows::ffi::{OsStrExt, OsStringExt},
        path::{Component, Prefix},
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    let candidate = match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::VerbatimDisk(_) => PathBuf::from(OsString::from_wide(&wide[4..])),
            Prefix::VerbatimUNC(_, _) => {
                let mut normal = vec![b'\\' as u16; 2];
                normal.extend_from_slice(&wide[8..]);
                PathBuf::from(OsString::from_wide(&normal))
            }
            _ => return path,
        },
        _ => return path,
    };
    if candidate.as_os_str().encode_wide().count() < 260
        && candidate
            .canonicalize()
            .is_ok_and(|resolved| resolved == path)
    {
        candidate
    } else {
        path
    }
}

impl Repo {
    fn editor_file(&self, file: impl AsRef<Path>) -> Result<PathBuf> {
        let file = file.as_ref();
        validate_file_path(file)?;
        let root = self
            .root()
            .canonicalize()
            .map_err(|error| GitError::new("gitIoFailed", error))?;
        let path = root.join(file);
        let resolved = path
            .canonicalize()
            .map_err(|error| GitError::new("editorFileUnavailable", error))?;
        // Do not let a repository symlink redirect an editor outside this checkout,
        // or into Git metadata. Existing regular files only.
        if resolved != path || !resolved.starts_with(&root) || !resolved.is_file() {
            return Err("editorFileUnavailable".into());
        }
        Ok(resolved)
    }

    pub(super) fn open_editor(&self, target: EditorTarget, editor: EditorCommand) -> Result<()> {
        let file = match target {
            EditorTarget::Path { path } => PathBuf::from(path),
            EditorTarget::Change { id } => {
                // The status ID preserves bytes that display text cannot represent.
                // Verify that the change still exists before using its current path.
                let (_, paths) = self.file(&id)?;
                PathBuf::from(paths.into_iter().next().ok_or("invalidGitPath")?)
            }
        };
        let file = self.editor_file(file)?;
        #[cfg(windows)]
        let file = editor_argument(file);
        if editor.program.trim().is_empty()
            || editor.program.contains(['\0', '\n', '\r'])
            || editor.args.len() > 64
            || editor
                .args
                .iter()
                .any(|arg| arg.len() > 8192 || arg.contains('\0'))
        {
            return Err("invalidEditorCommand".into());
        }
        // No shell expansion. Arguments are supplied separately, and the file is
        // always an absolute path, so a leading dash cannot become an option.
        let mut command = Command::new(editor_program(&editor.program)?);
        command
            .args(editor.args)
            .arg(file)
            .current_dir(self.root())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        #[cfg(target_os = "macos")]
        command.env("PATH", super::process::mac_git_path());
        let mut child = command
            .spawn()
            .map_err(|error| GitError::new("editorStartFailed", error))?;
        // An editor can stay open for hours. Reap it independently of Git's gate.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }

    pub(super) fn merge_tool(&self, id: &str) -> Result<()> {
        let (file, paths) = self.file(id)?;
        if !file.conflict || file.submodule || paths.len() != 1 {
            return Err("staleConflict".into());
        }
        // Apply the same filesystem boundary as the built-in conflict editor.
        self.conflict_path(id)?;
        let gui = self.optional_config(&["--get", "merge.guitool"])?;
        let tool = if gui.is_empty() {
            self.optional_config(&["--get", "merge.tool"])?
        } else {
            gui
        };
        if tool.is_empty() {
            return Err("mergeToolNotConfigured".into());
        }
        // Git's interactive success prompt cannot work in a desktop process.
        // Require an explicit exit-status contract instead of guessing success.
        let trusted = self.optional_config(&[
            "--bool",
            "--get",
            &format!("mergetool.{tool}.trustExitCode"),
        ])?;
        if trusted != "true" {
            return Err("mergeToolNeedsExitCode".into());
        }
        let mut command = self.command();
        command
            .args(["--literal-pathspecs", "mergetool", "--no-prompt"])
            .arg(format!("--tool={tool}"))
            .arg("--")
            .args(paths);
        execute(command, &[], None)?;
        if self
            .status()?
            .files
            .iter()
            .any(|item| item.id == id && item.conflict)
        {
            return Err("mergeToolUnresolved".into());
        }
        Ok(())
    }
}

fn editor_program(program: &str) -> Result<PathBuf> {
    #[cfg(windows)]
    {
        // Rust runs .cmd/.bat through cmd.exe, which would interpret characters
        // in a repository filename. Launch only a real executable on Windows.
        let path = Path::new(program);
        if path.is_absolute() {
            return if path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
            {
                Ok(path.to_path_buf())
            } else {
                Err("invalidEditorCommand".into())
            };
        }
        if path.components().count() != 1
            || path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| !extension.eq_ignore_ascii_case("exe"))
        {
            return Err("invalidEditorCommand".into());
        }
        let bundled = match program {
            "code" => Some("Microsoft VS Code/Code.exe"),
            "cursor" => Some("cursor/Cursor.exe"),
            "zed" => Some("Zed/zed.exe"),
            "subl" => Some("Sublime Text/subl.exe"),
            _ => None,
        };
        if let Some(relative) = bundled {
            let roots = [
                std::env::var_os("LOCALAPPDATA").map(|root| PathBuf::from(root).join("Programs")),
                std::env::var_os("ProgramFiles").map(PathBuf::from),
            ];
            for root in roots.into_iter().flatten() {
                let candidate = root.join(relative);
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
        let executable = if path.extension().is_some() {
            program.to_owned()
        } else {
            format!("{program}.exe")
        };
        for directory in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
            let candidate = directory.join(&executable);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        return Err(GitError::new(
            "editorStartFailed",
            "Choose the editor's .exe file in External tools.",
        ));
    }
    #[cfg(not(windows))]
    {
        #[cfg(target_os = "macos")]
        if !Path::new(program).is_absolute() {
            let bundled = match program {
                "code" => {
                    Some("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code")
                }
                "cursor" => Some("/Applications/Cursor.app/Contents/Resources/app/bin/cursor"),
                "zed" => Some("/Applications/Zed.app/Contents/MacOS/cli"),
                "subl" => Some("/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl"),
                _ => None,
            };
            if let Some(path) = bundled.filter(|path| Path::new(path).is_file()) {
                return Ok(path.into());
            }
        }
        Ok(Path::new(program).to_path_buf())
    }
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[test]
    fn editors_receive_ordinary_paths_for_existing_short_files() {
        let directory = tempfile::tempdir().unwrap();
        let nested = directory.path().join("nested/deeper");
        std::fs::create_dir_all(&nested).unwrap();
        let file = nested.join("image.png");
        std::fs::write(&file, b"test").unwrap();
        let canonical = file.canonicalize().unwrap();
        let argument = super::editor_argument(canonical.clone());
        assert!(!argument.to_string_lossy().starts_with(r"\\?\"));
        assert_eq!(argument.canonicalize().unwrap(), canonical);
    }

    use super::super::{
        tests::{commit_file, repo},
        Action,
    };
    use super::*;

    #[test]
    fn rejects_missing_files_and_paths_outside_the_checkout() {
        let (_dir, repo) = repo();
        commit_file(&repo, "file.txt", "text", "Base");
        assert!(repo.editor_file("file.txt").is_ok());
        for path in [
            "",
            ".",
            "file\0.txt",
            "../outside",
            ".git/config",
            ".GiT/config",
            "missing.txt",
            "/etc/passwd",
        ] {
            assert!(repo.editor_file(path).is_err(), "{path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(repo.root().join("file.txt"), repo.root().join("link.txt"))
                .unwrap();
            assert!(repo.editor_file("link.txt").is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn passes_editor_arguments_literally_and_does_not_wait_for_the_editor() {
        use std::{
            fs,
            os::unix::fs::PermissionsExt,
            time::{Duration, Instant},
        };
        let (dir, repo) = repo();
        let file = "--name with spaces.txt";
        commit_file(&repo, file, "text", "Base");
        let script = dir.path().join("fake-editor");
        fs::write(&script, "#!/bin/sh\nprintf '%s\\n' \"$@\" > editor-args\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        repo.open_editor(
            EditorTarget::Path { path: file.into() },
            EditorCommand {
                program: script.to_string_lossy().into(),
                args: vec!["$(touch should-not-exist)".into()],
            },
        )
        .unwrap();
        let start = Instant::now();
        while !dir.path().join("editor-args").exists() && start.elapsed() < Duration::from_secs(3) {
            std::thread::sleep(Duration::from_millis(20));
        }
        let args = fs::read_to_string(dir.path().join("editor-args")).unwrap();
        assert!(args.starts_with("$(touch should-not-exist)\n"));
        assert!(args.contains(repo.root().join(file).to_str().unwrap()));
        assert!(!dir.path().join("should-not-exist").exists());
    }

    #[cfg(unix)]
    fn capture_editor_path(repo: &Repo, target: EditorTarget, expected: &Path) {
        use std::{
            fs,
            os::unix::{ffi::OsStrExt, fs::PermissionsExt},
            time::{Duration, Instant},
        };
        let capture = tempfile::tempdir().unwrap();
        let output = capture.path().join("arguments");
        let script = capture.path().join("editor");
        fs::write(&script, "#!/bin/sh\nprintf '%s\\0' \"$2\" > \"$1\"\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let mut bytes = expected.as_os_str().as_bytes().to_vec();
        bytes.push(0);
        assert_eq!(
            repo.action(Action::OpenEditor {
                target,
                editor: EditorCommand {
                    program: script.to_str().unwrap().into(),
                    args: vec![output.to_str().unwrap().into()],
                },
            })
            .unwrap(),
            "editorOpened"
        );
        let start = Instant::now();
        while fs::read(&output).ok().as_deref() != Some(bytes.as_slice())
            && start.elapsed() < Duration::from_secs(3)
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(fs::read(&output).unwrap(), bytes);
    }

    // macOS filesystems cannot create these names; the index-only case below
    // still checks that unavailable names never resolve to a display alias.
    #[cfg(target_os = "linux")]
    fn check_editor_path_collisions(tracked: bool) {
        use std::{fs, os::unix::ffi::OsStrExt};
        let (_dir, repo) = repo();
        commit_file(&repo, "notes.txt", "base\n", "Base");
        let names: [&[u8]; 3] = [
            b"same\xff.txt",
            b"same\xfe.txt",
            "same\u{fffd}.txt".as_bytes(),
        ];
        for name in names {
            fs::write(
                repo.root().join(std::ffi::OsStr::from_bytes(name)),
                "base\n",
            )
            .unwrap();
        }
        if tracked {
            repo.run(["add", "--all"]).unwrap();
            repo.run(["commit", "--no-gpg-sign", "-m", "Track names"])
                .unwrap();
        }
        for name in names {
            fs::write(
                repo.root().join(std::ffi::OsStr::from_bytes(name)),
                "unsaved\n",
            )
            .unwrap();
        }
        let head = repo.text(["rev-parse", "HEAD"]).unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = fs::read(&index_path).unwrap();
        let files = repo.status().unwrap().files;
        assert_eq!(files.len(), 3);
        assert!(files.iter().all(|file| file.path == "same\u{fffd}.txt"));
        for name in names {
            let path = std::ffi::OsStr::from_bytes(name);
            let file = files
                .iter()
                .find(|file| Repo::file_paths(&file.id).unwrap()[0] == path)
                .unwrap();
            capture_editor_path(
                &repo,
                EditorTarget::Change {
                    id: file.id.clone(),
                },
                &repo.root().join(path),
            );
            assert_eq!(
                fs::read_to_string(repo.root().join(path)).unwrap(),
                "unsaved\n"
            );
        }
        assert_eq!(fs::read(&index_path).unwrap(), index);
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn opens_tracked_editor_targets_by_exact_bytes_without_changing_work() {
        check_editor_path_collisions(true);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn opens_untracked_editor_targets_by_exact_bytes_without_changing_work() {
        check_editor_path_collisions(false);
    }

    #[cfg(unix)]
    #[test]
    fn unavailable_editor_paths_never_fall_back_to_a_matching_display_name() {
        use std::{fs, os::unix::ffi::OsStrExt};
        let (_dir, repo) = repo();
        let display = "same\u{fffd}.txt";
        commit_file(&repo, display, "base\n", "Base");
        let head = repo.text(["rev-parse", "HEAD"]).unwrap();
        let blob = repo
            .text(["rev-parse", &format!("HEAD:{display}")])
            .unwrap();
        // Fetched trees and the index can contain names unsupported locally.
        let mut entries = Vec::new();
        for path in [b"same\xff.txt", b"same\xfe.txt"] {
            entries.extend_from_slice(format!("100644 {blob}\t").as_bytes());
            entries.extend_from_slice(path);
            entries.push(0);
        }
        let mut update = repo.command();
        update.args(["update-index", "-z", "--index-info"]);
        execute(update, &[], Some(&entries)).unwrap();
        fs::write(repo.root().join(display), "unsaved\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = fs::read(&index_path).unwrap();
        let files = repo.status().unwrap().files;
        assert_eq!(files.len(), 3);
        for file in files {
            assert_eq!(file.path, display);
            let path = Repo::file_paths(&file.id).unwrap().remove(0);
            let target = EditorTarget::Change { id: file.id };
            if path.as_bytes() == display.as_bytes() {
                assert_eq!(file.history_path.as_deref(), Some(display));
                capture_editor_path(&repo, target, &repo.root().join(display));
            } else {
                assert!(file.history_path.is_none());
                let result = repo.open_editor(
                    target,
                    EditorCommand {
                        program: String::new(),
                        args: vec![],
                    },
                );
                assert!(result.is_err_and(|error| error.key == "editorFileUnavailable"));
            }
        }
        assert_eq!(fs::read(&index_path).unwrap(), index);
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(
            fs::read_to_string(repo.root().join(display)).unwrap(),
            "unsaved\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn opens_a_renamed_change_at_its_current_path_and_rejects_its_stale_id() {
        let (_dir, repo) = repo();
        commit_file(&repo, "before.txt", "base\n", "Base");
        repo.run(["mv", "before.txt", "after.txt"]).unwrap();
        let file = repo.status().unwrap().files.remove(0);
        assert_eq!(file.original_path.as_deref(), Some("before.txt"));
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        capture_editor_path(
            &repo,
            EditorTarget::Change {
                id: file.id.clone(),
            },
            &repo.root().join("after.txt"),
        );
        assert_eq!(std::fs::read(&index_path).unwrap(), index);
        repo.run(["commit", "--no-gpg-sign", "-m", "Rename"])
            .unwrap();
        let result = repo.open_editor(
            EditorTarget::Change { id: file.id },
            EditorCommand {
                program: String::new(),
                args: vec![],
            },
        );
        assert!(result.is_err_and(|error| error.key == "changeMissing"));
        assert_eq!(
            std::fs::read_to_string(repo.root().join("after.txt")).unwrap(),
            "base\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn changed_editor_targets_keep_symlink_and_directory_guards() {
        use std::{fs, os::unix::fs::symlink};
        let (_dir, repo) = repo();
        commit_file(&repo, "file.txt", "base\n", "Base");
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("outside.txt"), "outside\n").unwrap();
        symlink(
            repo.root().join("file.txt"),
            repo.root().join("inside-link"),
        )
        .unwrap();
        symlink(
            outside.path().join("outside.txt"),
            repo.root().join("outside-link"),
        )
        .unwrap();
        symlink(
            repo.git_dir().unwrap().join("config"),
            repo.root().join("metadata-link"),
        )
        .unwrap();
        for file in repo.status().unwrap().files {
            let result = repo.open_editor(
                EditorTarget::Change { id: file.id },
                EditorCommand {
                    program: String::new(),
                    args: vec![],
                },
            );
            assert!(result.is_err_and(|error| error.key == "editorFileUnavailable"));
        }
        fs::remove_file(repo.root().join("file.txt")).unwrap();
        fs::create_dir(repo.root().join("file.txt")).unwrap();
        let file = repo
            .status()
            .unwrap()
            .files
            .into_iter()
            .find(|file| file.path == "file.txt")
            .unwrap();
        let result = repo.open_editor(
            EditorTarget::Change { id: file.id },
            EditorCommand {
                program: String::new(),
                args: vec![],
            },
        );
        assert!(result.is_err_and(|error| error.key == "editorFileUnavailable"));
        assert_eq!(
            fs::read_to_string(outside.path().join("outside.txt")).unwrap(),
            "outside\n"
        );
    }

    #[test]
    fn configured_merge_tool_resolves_the_selected_conflict() {
        let (_dir, repo) = repo();
        commit_file(&repo, "conflict.txt", "base\n", "Base");
        repo.run(["checkout", "-b", "other"]).unwrap();
        commit_file(&repo, "conflict.txt", "other\n", "Other");
        repo.run(["checkout", "main"]).unwrap();
        commit_file(&repo, "conflict.txt", "main\n", "Main");
        assert!(repo.run(["merge", "other"]).is_err());
        let id = repo
            .status()
            .unwrap()
            .files
            .into_iter()
            .find(|file| file.conflict)
            .unwrap()
            .id;
        repo.run(["config", "merge.tool", "diffinch-test"]).unwrap();
        repo.run([
            "config",
            "mergetool.diffinch-test.cmd",
            "printf 'resolved\\n' > \"$MERGED\"",
        ])
        .unwrap();
        assert!(repo
            .merge_tool(&id)
            .is_err_and(|error| error.key == "mergeToolNeedsExitCode"));
        repo.run(["config", "mergetool.diffinch-test.trustExitCode", "true"])
            .unwrap();
        repo.action(Action::MergeTool { id }).unwrap();
        assert!(!repo
            .status()
            .unwrap()
            .files
            .iter()
            .any(|file| file.conflict));
        assert_eq!(repo.text(["show", ":conflict.txt"]).unwrap(), "resolved");
        assert_eq!(repo.operation().unwrap().as_deref(), Some("merge"));
    }
}
