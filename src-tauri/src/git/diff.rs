use super::{
    bytes_to_os,
    images::{ImageSource, IMAGE_TOTAL_LIMIT},
    model::{Comparison, ComparisonFile, Diff, DiffContext, DiffOptions, FileChange},
    process::{execute, execute_with_limit, Output},
    refs::validate_oid,
    string, Repo, Result, OUTPUT_LIMIT,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use std::{
    collections::{hash_map::DefaultHasher, HashSet},
    ffi::OsString,
    hash::{Hash, Hasher},
    process::Command,
};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DiffRequest {
    File {
        id: String,
        staged: bool,
        options: DiffOptions,
    },
    Changes {
        staged: bool,
        options: DiffOptions,
    },
    Commit {
        id: String,
        options: DiffOptions,
    },
    Comparison {
        base: String,
        target: String,
        id: String,
        options: DiffOptions,
    },
}

impl DiffOptions {
    pub(super) fn limit(self) -> usize {
        OUTPUT_LIMIT << self.page.min(3)
    }

    pub(super) fn configure(self, git: &mut Command) {
        git.arg(match self.context {
            DiffContext::Three => "--unified=3",
            DiffContext::Ten => "--unified=10",
            DiffContext::All => "--unified=2147483647",
        });
        if self.ignore_whitespace {
            git.arg("--ignore-all-space");
        }
    }

    pub(super) fn execute(self, git: Command, accepted: &[i32]) -> Result<Output> {
        execute_with_limit(git, accepted, None, self.limit())
    }
}

pub(super) fn file_pathspecs(paths: &[OsString]) -> Result<Vec<OsString>> {
    paths
        .iter()
        .map(|path| {
            let mut pattern = b":(top,glob)".to_vec();
            let bytes = path.as_encoded_bytes();
            let name_start = bytes
                .iter()
                .rposition(|&byte| byte == b'/')
                .map_or(0, |i| i + 1);
            for (index, &byte) in bytes.iter().enumerate() {
                // Force wildcard matching even for ordinary names: a plain
                // literal path also matches a replacement directory's children.
                // Escaped glob metacharacters keep every filename byte literal.
                if index == name_start || matches!(byte, b'*' | b'?' | b'[' | b']' | b'\\') {
                    pattern.push(b'\\');
                }
                pattern.push(byte);
            }
            bytes_to_os(&pattern)
        })
        .collect()
}

impl Repo {
    pub(super) fn diff_command(&self) -> Command {
        let mut git = self.command();
        // Explicit auto-refresh configuration can override optional-lock defaults.
        // Previews must not write refreshed stat data back to the index.
        git.args(["--no-optional-locks", "-c", "diff.autoRefreshIndex=false"]);
        git
    }

    pub fn inspect_diff(&self, request: DiffRequest) -> Result<Diff> {
        match request {
            DiffRequest::File {
                id,
                staged,
                options,
            } => self.file_diff(&id, staged, options),
            DiffRequest::Changes { staged, options } => self.working_diff(staged, options),
            DiffRequest::Commit { id, options } => self.history_diff(&id, options),
            DiffRequest::Comparison {
                base,
                target,
                id,
                options,
            } => self.compare_file(&base, &target, &id, options),
        }
    }

    #[cfg(test)]
    pub(super) fn diff(&self, id: &str, staged: bool) -> Result<Diff> {
        self.file_diff(id, staged, DiffOptions::default())
    }

    pub fn file_diff(&self, id: &str, staged: bool, options: DiffOptions) -> Result<Diff> {
        let (file, paths) = self.file(id)?;
        let mut budget = IMAGE_TOTAL_LIMIT;
        self.diff_for_file(&file, &paths, staged, options, &mut budget)
    }

    fn diff_for_file(
        &self,
        file: &FileChange,
        paths: &[OsString],
        staged: bool,
        options: DiffOptions,
        budget: &mut usize,
    ) -> Result<Diff> {
        // With --untracked-files=all Git reports embedded repositories as
        // directories. A no-index diff would compare a child named "null".
        if file.worktree == '?' && (staged || paths[0].as_encoded_bytes().ends_with(b"/")) {
            return Ok(Diff::default());
        }
        let paths = Self::change_paths(file, paths, staged);
        let mut git = self.diff_command();
        git.args([
            "--no-literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--ignore-submodules=none",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--submodule=short",
        ]);
        options.configure(&mut git);
        if file.worktree == '?' {
            git.args(["--no-index", "--", "/dev/null"]).arg(&paths[0]);
        } else {
            if staged {
                git.arg("--cached");
            }
            git.arg("--").args(file_pathspecs(paths)?);
        }
        let output = options.execute(git, if file.worktree == '?' { &[1] } else { &[] })?;
        let code = if staged { file.index } else { file.worktree };
        let eligible = code == 'M'
            && !file.conflict
            && !file.submodule
            && paths.len() == 1
            && !options.ignore_whitespace
            && !self.is_lfs_path(&paths[0])?;
        let mut diff = make_diff(output, eligible);
        if file.worktree == '?' {
            diff.images.extend(self.untracked_image(&paths[0], budget)?);
        } else {
            let source = if staged {
                ImageSource::Index
            } else {
                ImageSource::Worktree
            };
            diff.images = self.image_previews(source, paths, budget)?;
        }
        Ok(diff)
    }

    #[cfg(test)]
    pub(super) fn changes_diff(&self, staged: bool) -> Result<Diff> {
        self.working_diff(staged, DiffOptions::default())
    }

    pub fn working_diff(&self, staged: bool, options: DiffOptions) -> Result<Diff> {
        let mut git = self.diff_command();
        git.args([
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--ignore-submodules=none",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--submodule=short",
        ]);
        if staged {
            git.args(["--cached", "--diff-filter=u"]);
        }
        options.configure(&mut git);
        git.arg("--");
        let mut output = options.execute(git, &[])?;
        let mut budget = IMAGE_TOTAL_LIMIT;
        let source = if staged {
            ImageSource::Index
        } else {
            ImageSource::Worktree
        };
        let mut images = self.image_previews(source, &[], &mut budget)?;
        if !staged && !output.truncated {
            for file in self
                .status()?
                .files
                .iter()
                .filter(|file| file.worktree == '?')
            {
                let paths = Self::file_paths(&file.id)?;
                let diff = self.diff_for_file(file, &paths, false, options, &mut budget)?;
                images.extend(diff.images);
                let remaining = options.limit().saturating_sub(output.bytes.len());
                let bytes = diff.text.as_bytes();
                output
                    .bytes
                    .extend_from_slice(&bytes[..bytes.len().min(remaining)]);
                output.truncated |= diff.truncated || bytes.len() > remaining;
                if output.truncated {
                    break;
                }
            }
        }
        let mut diff = make_diff(output, false);
        diff.images = images;
        Ok(diff)
    }

    pub fn commit_message(&self, id: &str) -> Result<String> {
        validate_oid(id)?;
        self.text([
            "show",
            "--no-patch",
            "--no-show-signature",
            "--format=%B",
            id,
            "--",
        ])
    }

    #[cfg(test)]
    pub(super) fn commit_diff(&self, id: &str) -> Result<Diff> {
        self.history_diff(id, DiffOptions::default())
    }

    pub fn history_diff(&self, id: &str, options: DiffOptions) -> Result<Diff> {
        validate_oid(id)?;
        let parent = options
            .parent
            .map(|index| -> Result<String> {
                if index == 0 {
                    return Err("invalidDiffParent".into());
                }
                self.text(["rev-parse", "--verify", &format!("{id}^{index}")])
                    .map_err(|error| {
                        if error.key == "gitOutput" {
                            "invalidDiffParent".into()
                        } else {
                            error
                        }
                    })
            })
            .transpose()?;
        let mut git = self.diff_command();
        if parent.is_some() {
            git.arg("diff");
        } else {
            git.args([
                "show",
                "--format=",
                "--first-parent",
                "--diff-merges=first-parent",
            ]);
        }
        git.args([
            "--patch",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--ignore-submodules=none",
            "--submodule=short",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ]);
        options.configure(&mut git);
        git.args(parent.as_deref()).args([id, "--"]);
        let output = options.execute(git, &[])?;
        let mut diff = make_diff(output, false);
        let mut budget = IMAGE_TOTAL_LIMIT;
        let source = parent.as_deref().map_or(ImageSource::Commit(id), |parent| {
            ImageSource::Comparison(parent, id)
        });
        diff.images = self.image_previews(source, &[], &mut budget)?;
        Ok(diff)
    }

    pub(super) fn apply_hunk(
        &self,
        id: &str,
        staged: bool,
        index: usize,
        token: &str,
        options: DiffOptions,
        selected: Option<&[usize]>,
    ) -> Result<()> {
        let diff = self.file_diff(id, staged, options)?;
        if diff.hunk_token.as_deref() != Some(token) {
            return Err("staleDiff".into());
        }
        let mut lines = diff.text.split_inclusive('\n');
        let leading: Vec<&str> = lines
            .by_ref()
            .take_while(|line| !line.starts_with("@@ "))
            .collect();
        let header: String = leading.concat();
        let hunk = diff.text[header.len()..].split_inclusive('\n');
        let mut hunks = hunk.peekable();
        let mut patch = header;
        for _ in 0..index {
            hunks.next().ok_or("missingHunk")?;
            while hunks.peek().is_some_and(|line| !line.starts_with("@@ ")) {
                hunks.next();
            }
        }
        let heading = hunks
            .next()
            .filter(|line| line.starts_with("@@ "))
            .ok_or("missingHunk")?;
        let lines: Vec<_> = hunks.take_while(|line| !line.starts_with("@@ ")).collect();
        if let Some(selected) = selected {
            patch.push_str(&partial_hunk(heading, &lines, selected, staged)?);
        } else {
            patch.push_str(heading);
            patch.extend(lines);
        }
        let mut git = self.command();
        git.args(["apply", "--cached", "--whitespace=nowarn"]);
        if selected.is_some() {
            git.arg("--unidiff-zero");
        }
        if staged && selected.is_none() {
            git.arg("--reverse");
        }
        git.arg("-");
        execute(git, &[], Some(patch.as_bytes()))?;
        Ok(())
    }

    pub(super) fn resolve_comparison_ref(&self, reference: &str) -> Result<String> {
        self.text([
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ])
    }

    pub fn compare(&self, base: &str, target: &str, from_merge_base: bool) -> Result<Comparison> {
        let mut base = self.resolve_comparison_ref(base)?;
        let target = self.resolve_comparison_ref(target)?;
        if from_merge_base {
            base = self.text(["merge-base", &base, &target])?;
        }
        let mut git = self.diff_command();
        git.args([
            "diff",
            "--numstat",
            "-z",
            "--find-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=none",
            &base,
            &target,
            "--",
        ]);
        let output = execute(git, &[], None)?;
        if output.truncated {
            return Err("tooManyPaths".into());
        }
        let mut records = output.bytes.split(|byte| *byte == 0);
        let mut files = Vec::new();
        while let Some(record) = records.next() {
            if record.is_empty() {
                break;
            }
            let mut fields = record.splitn(3, |byte| *byte == b'\t');
            let additions = fields.next().and_then(|value| string(value).parse().ok());
            let deletions = fields.next().and_then(|value| string(value).parse().ok());
            let path = fields.next().ok_or("incompleteStatus")?;
            let (path, original) = if path.is_empty() {
                let original = records.next().ok_or("incompleteStatus")?;
                (records.next().ok_or("incompleteStatus")?, Some(original))
            } else {
                (path, None)
            };
            let mut id = format!("comparison:{}", URL_SAFE_NO_PAD.encode(path));
            if let Some(original) = original {
                id.push('.');
                id.push_str(&URL_SAFE_NO_PAD.encode(original));
            }
            files.push(ComparisonFile {
                id,
                path: string(path),
                original_path: original.map(string),
                additions,
                deletions,
            });
        }
        Ok(Comparison {
            base,
            target,
            files,
        })
    }

    pub fn compare_file(
        &self,
        base: &str,
        target: &str,
        id: &str,
        options: DiffOptions,
    ) -> Result<Diff> {
        validate_oid(base)?;
        validate_oid(target)?;
        let paths = Self::file_paths(id)?;
        let mut git = self.diff_command();
        git.args([
            "--no-literal-pathspecs",
            "diff",
            "--find-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--ignore-submodules=none",
            "--submodule=short",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ]);
        options.configure(&mut git);
        git.args([base, target, "--"]).args(file_pathspecs(&paths)?);
        let mut diff = make_diff(options.execute(git, &[])?, false);
        let mut budget = IMAGE_TOTAL_LIMIT;
        diff.images =
            self.image_previews(ImageSource::Comparison(base, target), &paths, &mut budget)?;
        Ok(diff)
    }
}

fn partial_hunk(
    heading: &str,
    lines: &[&str],
    selected: &[usize],
    reverse: bool,
) -> Result<String> {
    let selected: HashSet<_> = selected.iter().copied().collect();
    let mut matched = 0;
    let mut body = String::new();
    let mut old_count = 0;
    let mut new_count = 0;
    let mut emitted = None;
    let mut new_eof = false;
    for (index, line) in lines.iter().enumerate() {
        let prefix = match line.as_bytes().first() {
            Some(b'+') if reverse => b'-',
            Some(b'-') if reverse => b'+',
            Some(&prefix) => prefix,
            None => return Err("missingHunk".into()),
        };
        if prefix == b'\\' {
            if let Some(prefix) = emitted {
                body.push_str(line);
                new_eof |= prefix != b'-';
            }
            continue;
        }
        let keep = selected.contains(&index) && matches!(prefix, b'+' | b'-');
        matched += usize::from(keep);
        let output = match (prefix, keep) {
            (b'+', false) => None,
            (b'-', false) => Some(b' '),
            (b' ' | b'+' | b'-', _) => Some(prefix),
            _ => return Err("missingHunk".into()),
        };
        emitted = output;
        if let Some(output) = output {
            // Git accepts an EOF marker before more output and concatenates
            // those lines. Refuse that selection instead of changing its meaning.
            if new_eof && output != b'-' {
                return Err("partialHunkNoNewline".into());
            }
            old_count += usize::from(output != b'+');
            new_count += usize::from(output != b'-');
            body.push(output as char);
            body.push_str(&line[1..]);
        }
    }
    if matched == 0 || matched != selected.len() {
        return Err("missingHunk".into());
    }
    let range = heading
        .split_ascii_whitespace()
        .nth(if reverse { 2 } else { 1 })
        .ok_or("missingHunk")?;
    let mut coordinates = range[1..].split(',');
    let start: usize = coordinates
        .next()
        .and_then(|value| value.parse().ok())
        .ok_or("missingHunk")?;
    let old_start = if coordinates.next() == Some("0") && old_count > 0 {
        start + 1
    } else {
        start
    };
    let new_start = match (old_count, new_count) {
        (0, _) => old_start + 1,
        (_, 0) => old_start.saturating_sub(1),
        _ => old_start,
    };
    Ok(format!(
        "@@ -{old_start},{old_count} +{new_start},{new_count} @@\n{body}"
    ))
}

pub(super) fn make_diff(output: Output, eligible: bool) -> Diff {
    let valid_text = std::str::from_utf8(&output.bytes).is_ok();
    let text = string(&output.bytes);
    let can_apply = eligible
        && valid_text
        && !output.truncated
        && text
            .lines()
            .filter(|line| line.starts_with("diff --git "))
            .count()
            == 1
        && !text.lines().any(|line| {
            line.starts_with("old mode ")
                || line.get(1..).is_some_and(|content| {
                    matches!(
                        content,
                        "version https://git-lfs.github.com/spec/v1"
                            | "version https://hawser.github.com/spec/v1"
                    )
                })
                || line.starts_with("new mode ")
                || line.starts_with("Submodule ")
                || line.starts_with("index ") && line.ends_with(" 160000")
        })
        && text.lines().any(|line| line.starts_with("@@ "));
    let hunk_token = can_apply.then(|| {
        let mut hasher = DefaultHasher::new();
        output.bytes.hash(&mut hasher);
        format!("{:016x}", hasher.finish())
    });
    Diff {
        text,
        truncated: output.truncated,
        hunk_token,
        images: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::{
        model::Action,
        tests::{commit_file, repo},
    };

    #[test]
    fn working_diff_reads_preserve_the_index_when_stat_data_is_outdated() {
        for whole_change in [true, false] {
            let (dir, repo) = repo();
            commit_file(&repo, "notes.txt", "before\n", "Before");
            let head = commit_file(&repo, "unchanged.svg", "<svg/>\n", "Other file");
            repo.run(["config", "diff.autoRefreshIndex", "true"])
                .unwrap();
            std::fs::write(dir.path().join("notes.txt"), "unsaved edit\n").unwrap();
            std::fs::OpenOptions::new()
                .write(true)
                .open(dir.path().join("unchanged.svg"))
                .unwrap()
                .set_times(std::fs::FileTimes::new().set_modified(
                    std::time::SystemTime::now() + std::time::Duration::from_secs(3600),
                ))
                .unwrap();
            let id = repo.status().unwrap().files.remove(0).id;
            let index_path = repo.git_dir().unwrap().join("index");
            let index = std::fs::read(&index_path).unwrap();
            let diff = if whole_change {
                repo.working_diff(false, DiffOptions::default())
            } else {
                repo.file_diff(&id, false, DiffOptions::default())
            }
            .unwrap();
            assert!(diff.text.contains("-before\n+unsaved edit\n"));
            assert!(!diff.text.contains("unchanged.svg"));
            assert_eq!(diff.images.len(), 0);
            assert_eq!(std::fs::read(&index_path).unwrap(), index);
            assert_eq!(
                std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
                "unsaved edit\n"
            );
            assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
            assert_eq!(
                repo.text(["config", "diff.autoRefreshIndex"]).unwrap(),
                "true"
            );
            if whole_change {
                std::fs::write(dir.path().join("notes.txt"), "before\n").unwrap();
                let clean = repo.working_diff(false, DiffOptions::default()).unwrap();
                assert!(clean.text.is_empty());
                assert_eq!(clean.images.len(), 0);
                assert_eq!(std::fs::read(&index_path).unwrap(), index);
            }
        }
    }

    #[test]
    fn commit_patches_keep_path_prefixes_when_git_disables_them() {
        let (dir, repo) = repo();
        std::fs::create_dir(dir.path().join("b")).unwrap();
        let root = commit_file(&repo, "b/notes.txt", "before\n", "Initial");
        let tip = commit_file(&repo, "b/notes.txt", "after\n", "Update");
        repo.run(["config", "diff.noprefix", "true"]).unwrap();
        std::fs::write(dir.path().join("b/notes.txt"), "unsaved draft\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        let initial = repo.history_diff(&root, DiffOptions::default()).unwrap();
        assert!(initial.text.contains("+++ b/b/notes.txt\n"));
        for parent in [None, Some(1)] {
            let diff = repo
                .history_diff(
                    &tip,
                    DiffOptions {
                        parent,
                        ..DiffOptions::default()
                    },
                )
                .unwrap();
            assert!(diff.text.contains("--- a/b/notes.txt\n+++ b/b/notes.txt\n"));
            assert!(diff.text.contains("-before\n+after\n"));
            assert!(!diff.text.contains("unsaved draft"));
        }
        assert_eq!(std::fs::read(&index_path).unwrap(), index);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("b/notes.txt")).unwrap(),
            "unsaved draft\n"
        );
        assert_eq!(repo.text(["config", "diff.noprefix"]).unwrap(), "true");
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_interrupts_a_diff_read_and_preserves_the_index_and_worktree() {
        use std::{
            os::unix::fs::PermissionsExt,
            sync::Arc,
            thread,
            time::{Duration, Instant},
        };
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes.txt", "before\n", "Before");
        std::fs::write(dir.path().join("notes.txt"), "unsaved\n").unwrap();
        let id = repo.status().unwrap().files.remove(0).id;
        let git_dir = repo.git_dir().unwrap();
        let index = std::fs::read(git_dir.join("index")).unwrap();
        let monitor = git_dir.join("slow-fsmonitor");
        std::fs::write(
            &monitor,
            "#!/bin/sh\ntouch \"$(dirname \"$0\")/diff-started\"\nsleep 8\n",
        )
        .unwrap();
        std::fs::set_permissions(&monitor, std::fs::Permissions::from_mode(0o755)).unwrap();
        repo.run(["config", "core.fsmonitor", monitor.to_str().unwrap()])
            .unwrap();
        let started = git_dir.join("diff-started");
        let cancelled = Arc::new(crate::git::Cancellation::default());
        let signal = cancelled.clone();
        let before = Instant::now();
        thread::scope(|scope| {
            scope.spawn(|| {
                while !started.exists() && before.elapsed() < Duration::from_secs(4) {
                    thread::sleep(Duration::from_millis(5));
                }
                signal.cancel();
            });
            let result = crate::git::with_operation(
                cancelled,
                |_| {},
                || {
                    repo.inspect_diff(DiffRequest::File {
                        id,
                        staged: false,
                        options: DiffOptions::default(),
                    })
                },
            );
            assert!(result.is_err_and(|error| error.key == "operationInterrupted"));
        });
        assert!(started.exists() && before.elapsed() < Duration::from_secs(5));
        assert_eq!(std::fs::read(git_dir.join("index")).unwrap(), index);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "unsaved\n"
        );
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
    }

    #[test]
    fn parent_resolution_preserves_cancellation_errors() {
        let (_dir, repo) = repo();
        let cancelled = std::sync::Arc::new(crate::git::Cancellation::default());
        cancelled.cancel();
        let result = crate::git::with_operation(
            cancelled,
            |_| {},
            || {
                repo.history_diff(
                    &"a".repeat(40),
                    DiffOptions {
                        parent: Some(2),
                        ..Default::default()
                    },
                )
            },
        );
        assert!(result.is_err_and(|error| error.key == "operationInterrupted"));
    }

    #[test]
    fn partial_staging_rejects_joining_lines_at_an_unterminated_eof() {
        for (prefix, ending) in [("keep\n", ""), ("keep\r\n", "\r\n")] {
            for staged in [false, true] {
                let (dir, repo) = repo();
                let before = format!("{prefix}old");
                let after = format!("{prefix}new{ending}");
                commit_file(&repo, "notes.txt", &before, "Before");
                let head = commit_file(&repo, "other.txt", "original\n", "Other");
                std::fs::write(dir.path().join("other.txt"), "staged draft\n").unwrap();
                repo.run(["add", "other.txt"]).unwrap();
                std::fs::write(dir.path().join("notes.txt"), &after).unwrap();
                if staged {
                    repo.run(["add", "notes.txt"]).unwrap();
                }
                let id = repo
                    .status()
                    .unwrap()
                    .files
                    .into_iter()
                    .find(|file| file.path == "notes.txt")
                    .unwrap()
                    .id;
                let diff = repo.file_diff(&id, staged, DiffOptions::default()).unwrap();
                let lines: Vec<_> = diff
                    .text
                    .lines()
                    .skip_while(|line| !line.starts_with("@@ "))
                    .skip(1)
                    .collect();
                let selected = lines
                    .iter()
                    .position(|line| *line == if staged { "-old" } else { "+new" })
                    .unwrap();
                let index_path = repo.git_dir().unwrap().join("index");
                let index = std::fs::read(&index_path).unwrap();
                assert!(repo
                    .action(Action::Hunk {
                        id: id.clone(),
                        staged,
                        index: 0,
                        token: diff.hunk_token.clone().unwrap(),
                        page: None,
                        context: DiffContext::Three,
                        lines: Some(vec![selected]),
                    })
                    .is_err_and(|error| error.key == "partialHunkNoNewline"));
                assert_eq!(std::fs::read(&index_path).unwrap(), index);

                // Selecting the replacement together remains valid in either direction.
                let selected = lines
                    .iter()
                    .enumerate()
                    .filter_map(|(index, line)| {
                        (line.starts_with('+') || line.starts_with('-')).then_some(index)
                    })
                    .collect();
                repo.action(Action::Hunk {
                    id,
                    staged,
                    index: 0,
                    token: diff.hunk_token.unwrap(),
                    page: None,
                    context: DiffContext::Three,
                    lines: Some(selected),
                })
                .unwrap();
                assert_eq!(
                    repo.run(["show", ":notes.txt"]).unwrap().bytes,
                    if staged {
                        before.as_bytes()
                    } else {
                        after.as_bytes()
                    }
                );
                assert_eq!(
                    repo.run(["show", ":other.txt"]).unwrap().bytes,
                    b"staged draft\n"
                );
                assert_eq!(
                    std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
                    after
                );
                assert_eq!(
                    std::fs::read_to_string(dir.path().join("other.txt")).unwrap(),
                    "staged draft\n"
                );
                assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
            }
        }
    }

    #[test]
    fn selected_line_edits_preserve_unchanged_unterminated_eof() {
        let (dir, repo) = repo();
        let before = "first\nold\nlast";
        let after = "first\nnew\nlast";
        let head = commit_file(&repo, "notes.txt", before, "Before");
        std::fs::write(dir.path().join("notes.txt"), after).unwrap();
        let id = repo.status().unwrap().files.remove(0).id;
        for staged in [false, true] {
            let diff = repo.file_diff(&id, staged, DiffOptions::default()).unwrap();
            assert!(diff.text.ends_with(" last\n\\ No newline at end of file\n"));
            let selected = diff
                .text
                .lines()
                .skip_while(|line| !line.starts_with("@@ "))
                .skip(1)
                .enumerate()
                .filter_map(|(index, line)| matches!(line, "-old" | "+new").then_some(index))
                .collect();
            repo.action(Action::Hunk {
                id: id.clone(),
                staged,
                index: 0,
                token: diff.hunk_token.unwrap(),
                page: None,
                context: DiffContext::Three,
                lines: Some(selected),
            })
            .unwrap();
            assert_eq!(
                repo.run(["show", ":notes.txt"]).unwrap().bytes,
                if staged {
                    before.as_bytes()
                } else {
                    after.as_bytes()
                }
            );
            assert_eq!(
                std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
                after
            );
            assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
        }
    }

    #[test]
    fn expanded_context_keeps_selected_line_staging_safe() {
        for context in [DiffContext::Ten, DiffContext::All] {
            let (dir, repo) = repo();
            let original: String = (0..80).map(|i| format!("Line {i}\n")).collect();
            commit_file(&repo, "notes.txt", &original, "Before");
            let modified = original
                .replace("Line 20\n", "First\n")
                .replace("Line 60\n", "Second\n");
            std::fs::write(dir.path().join("notes.txt"), &modified).unwrap();
            let id = repo.status().unwrap().files.remove(0).id;
            let options = DiffOptions {
                context,
                ..Default::default()
            };
            let diff = repo.file_diff(&id, false, options).unwrap();
            assert!(diff.text.contains(" Line 10\n"));
            if matches!(context, DiffContext::All) {
                assert!(diff.text.contains(" Line 79\n"));
            }
            assert!(!repo.diff(&id, false).unwrap().text.contains(" Line 10\n"));
            let token = diff.hunk_token.unwrap();
            let lines = diff
                .text
                .lines()
                .skip_while(|line| !line.starts_with("@@ "))
                .skip(1)
                .take_while(|line| !line.starts_with("@@ "))
                .enumerate()
                .filter(|(_, line)| *line == "-Line 20" || *line == "+First")
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            assert_eq!(lines.len(), 2);
            assert!(repo
                .action(Action::Hunk {
                    id: id.clone(),
                    staged: false,
                    index: 0,
                    token: token.clone(),
                    page: None,
                    context: DiffContext::Three,
                    lines: Some(lines.clone())
                })
                .is_err_and(|error| error.key == "staleDiff"));
            repo.action(Action::Hunk {
                id: id.clone(),
                staged: false,
                index: 0,
                token: token.clone(),
                page: None,
                context,
                lines: Some(lines),
            })
            .unwrap();
            let staged = repo.text(["show", ":notes.txt"]).unwrap();
            assert!(staged.contains("First\n"));
            assert!(staged.contains("Line 60\n"));
            assert!(!staged.contains("Second\n"));
            assert_eq!(
                std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
                modified
            );
            assert!(repo
                .action(Action::Hunk {
                    id,
                    staged: false,
                    index: 0,
                    token,
                    page: None,
                    context,
                    lines: None
                })
                .is_err_and(|error| error.key == "staleDiff"));
        }
    }

    #[test]
    fn merge_parent_selection_changes_text_and_images_without_mutation() {
        let (_dir, repo) = repo();
        let base = commit_file(&repo, "base.txt", "base\n", "Base");
        let branch = repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap();
        repo.run(["checkout", "-b", "topic"]).unwrap();
        commit_file(&repo, "topic.svg", "<svg>topic</svg>\n", "Topic");
        repo.run(["checkout", &branch]).unwrap();
        commit_file(&repo, "main.svg", "<svg>main</svg>\n", "Main");
        repo.run(["merge", "--no-ff", "-m", "Merge", "topic"])
            .unwrap();
        let merge = repo.text(["rev-parse", "HEAD"]).unwrap();
        let first = repo.history_diff(&merge, DiffOptions::default()).unwrap();
        let explicit = repo
            .history_diff(
                &merge,
                DiffOptions {
                    parent: Some(1),
                    ..Default::default()
                },
            )
            .unwrap();
        let second = repo
            .history_diff(
                &merge,
                DiffOptions {
                    parent: Some(2),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(first.text, explicit.text);
        assert!(first.text.contains("+<svg>topic</svg>"));
        assert!(!first.text.contains("+<svg>main</svg>"));
        assert!(second.text.contains("+<svg>main</svg>"));
        assert!(!second.text.contains("+<svg>topic</svg>"));
        assert_eq!(first.images.len(), 1);
        assert_eq!(second.images.len(), 1);
        assert_eq!(
            serde_json::to_value(&first.images[0]).unwrap()["path"],
            "topic.svg"
        );
        assert_eq!(
            serde_json::to_value(&second.images[0]).unwrap()["path"],
            "main.svg"
        );
        for parent in [0, 3, usize::MAX] {
            assert!(repo
                .history_diff(
                    &merge,
                    DiffOptions {
                        parent: Some(parent),
                        ..Default::default()
                    }
                )
                .is_err_and(|error| error.key == "invalidDiffParent"));
        }
        assert!(repo
            .history_diff(
                &base,
                DiffOptions {
                    context: DiffContext::All,
                    ..Default::default()
                }
            )
            .unwrap()
            .text
            .contains("+base"));
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), merge);
        assert!(repo.status().unwrap().files.is_empty());
    }

    #[test]
    fn preserves_blank_context_and_partial_staging_under_user_diff_settings() {
        let (dir, repo) = repo();
        let base = commit_file(&repo, "notes.txt", "one\n\nold\n\nend\n", "Before");
        repo.run(["config", "diff.suppressBlankEmpty", "true"])
            .unwrap();
        std::fs::write(dir.path().join("notes.txt"), "one\n\nnew\n\nend\n").unwrap();
        let id = repo.status().unwrap().files.remove(0).id;
        for staged in [false, true] {
            let diff = repo.file_diff(&id, staged, DiffOptions::default()).unwrap();
            assert!(diff.text.contains("\n \n"));
            assert!(!diff.text.contains("\n\n"));
            repo.action(Action::Hunk {
                context: Default::default(),
                id: id.clone(),
                staged,
                index: 0,
                token: diff.hunk_token.unwrap(),
                page: None,
                lines: Some(vec![2, 3]),
            })
            .unwrap();
        }
        assert_eq!(
            repo.text(["show", ":notes.txt"]).unwrap(),
            "one\n\nold\n\nend"
        );
        assert!(repo
            .working_diff(false, DiffOptions::default())
            .unwrap()
            .text
            .contains("\n \n"));
        let target = commit_file(&repo, "notes.txt", "one\n\nnew\n\nend\n", "After");
        assert!(repo
            .history_diff(&target, DiffOptions::default())
            .unwrap()
            .text
            .contains("\n \n"));
        let comparison = repo.compare(&base, &target, false).unwrap();
        assert!(repo
            .compare_file(
                &base,
                &target,
                &comparison.files[0].id,
                DiffOptions::default()
            )
            .unwrap()
            .text
            .contains("\n \n"));
    }
}
