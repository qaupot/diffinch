use super::{
    diff::{file_pathspecs, make_diff},
    images::{ImageSource, IMAGE_TOTAL_LIMIT},
    model::{Commit, Diff, DiffOptions},
    process::check_operation,
    refs::validate_oid,
    GitError, Repo, Result, OUTPUT_LIMIT,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{hash_map::Entry, HashMap},
    ffi::OsString,
    path::{Component, Path},
};

const BLAME_PAGE: usize = 300;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileInspectionRequest {
    Catalog {
        revision: String,
    },
    History {
        revision: String,
        file: String,
        limit: usize,
    },
    Blame {
        revision: String,
        file: String,
        page: usize,
    },
    Diff {
        revision: String,
        file: String,
        previous_path: Option<String>,
        options: DiffOptions,
    },
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum FileInspectionResult {
    Catalog(FileCatalog),
    History(FileHistory),
    Blame(FileBlame),
    Diff(Diff),
}

#[derive(Serialize)]
pub struct FileCatalog {
    revision: String,
    files: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRevision {
    #[serde(flatten)]
    commit: Commit,
    path: String,
    previous_path: Option<String>,
    deleted: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistory {
    commits: Vec<FileRevision>,
    has_more: bool,
}

struct HistoricalChange {
    previous_path: Option<String>,
    deleted: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    id: String,
    author: String,
    email: String,
    timestamp: i64,
    summary: String,
    original_line: usize,
    line: usize,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBlame {
    lines: Vec<BlameLine>,
    total_lines: usize,
    page: usize,
    page_size: usize,
    has_more: bool,
}

// These paths are Git protocol values, never pathspec patterns or shell input.
pub(super) fn validate_file_path(file: impl AsRef<Path>) -> Result<()> {
    let file = file.as_ref();
    if file.as_os_str().is_empty()
        || file.as_os_str().as_encoded_bytes().contains(&0)
        || file.is_absolute()
        || file.components().any(|part| match part {
            Component::Normal(name) => name
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(".git")),
            _ => true,
        })
    {
        return Err("invalidGitPath".into());
    }
    Ok(())
}

impl Repo {
    pub fn inspect_file(&self, request: FileInspectionRequest) -> Result<FileInspectionResult> {
        match request {
            FileInspectionRequest::Catalog { revision } => self
                .file_catalog(&revision)
                .map(FileInspectionResult::Catalog),
            FileInspectionRequest::History {
                revision,
                file,
                limit,
            } => self
                .file_history(&revision, &file, limit)
                .map(FileInspectionResult::History),
            FileInspectionRequest::Blame {
                revision,
                file,
                page,
            } => self
                .file_blame(&revision, &file, page)
                .map(FileInspectionResult::Blame),
            FileInspectionRequest::Diff {
                revision,
                file,
                previous_path,
                options,
            } => self
                .file_revision_diff(&revision, &file, previous_path.as_deref(), options)
                .map(FileInspectionResult::Diff),
        }
    }

    pub fn file_catalog(&self, revision: &str) -> Result<FileCatalog> {
        let revision = self.resolve_comparison_ref(revision)?;
        let output = self.run([
            "ls-tree",
            "-r",
            "-z",
            "--name-only",
            "--full-tree",
            &revision,
            "--",
        ])?;
        if output.truncated {
            return Err("tooManyPaths".into());
        }
        let files = output
            .bytes
            .split(|byte| *byte == 0)
            .filter(|path| !path.is_empty())
            .map(|path| String::from_utf8(path.to_vec()).map_err(|_| "pathEncoding".into()))
            .collect::<Result<Vec<_>>>()?;
        Ok(FileCatalog { revision, files })
    }

    pub fn file_history(&self, revision: &str, file: &str, limit: usize) -> Result<FileHistory> {
        validate_oid(revision)?;
        validate_file_path(file)?;
        let limit = limit.clamp(1, 2000);
        let mut count = limit + 1;
        let mut merge_changes = HashMap::new();
        loop {
            let output = self.run([
                // Keep the main walk and --follow's rename diffs consistent even
                // when the user's terminal diff hides submodules.
                "-c",
                "diff.ignoreSubmodules=none",
                "--literal-pathspecs",
                "log",
                "--follow",
                // Include merge headers without redirecting --follow through
                // a first-parent rename. Inspect their changes separately.
                "--diff-merges=combined",
                "--find-renames",
                "--name-status",
                "-z",
                "--no-show-signature",
                "--no-notes",
                "--no-ext-diff",
                "--no-textconv",
                "--no-relative",
                "--ignore-submodules=none",
                "--encoding=UTF-8",
                "--format=%H%x00%h%x00%P%x00%s%x00%an%x00%aI%x00%ae",
                &format!("--max-count={count}"),
                revision,
                "--",
                file,
            ])?;
            if output.truncated {
                return Err("tooMuchData".into());
            }
            let (history, scanned) = parse_history(&output.bytes, file, limit, |entry| {
                let key = (entry.commit.id.clone(), entry.path.clone());
                let change = match merge_changes.entry(key) {
                    Entry::Occupied(slot) => slot.into_mut(),
                    Entry::Vacant(slot) => slot.insert(self.merge_file_change(entry)?),
                };
                if let Some(change) = change {
                    entry.previous_path = change.previous_path.clone();
                    entry.deleted = change.deleted;
                    Ok(true)
                } else {
                    Ok(false)
                }
            })?;
            if history.has_more || scanned < count {
                return Ok(history);
            }
            // A literal path also matches a past replacement directory. Read
            // farther when filtered child-only commits consumed the page, while
            // keeping --follow intact and preserving the bounded output limit.
            count = count.checked_mul(2).ok_or("tooMuchData")?;
        }
    }

    fn merge_file_change(&self, entry: &FileRevision) -> Result<Option<HistoricalChange>> {
        let parent = entry.commit.parents.first().ok_or("incompleteStatus")?;
        validate_oid(parent)?;
        let mut git = self.diff_command();
        git.args([
            "-c",
            "diff.ignoreSubmodules=none",
            "--literal-pathspecs",
            "diff-tree",
            "--follow",
            "-r",
            "--find-renames",
            "--name-status",
            "-z",
            "--no-commit-id",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--ignore-submodules=none",
            parent,
            &entry.commit.id,
            "--",
            &entry.path,
        ]);
        let output = super::process::execute(git, &[], None)?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        let text = std::str::from_utf8(&output.bytes).map_err(|_| "pathEncoding")?;
        let mut fields = text.split_terminator('\0');
        while let Some(status) = fields.next() {
            check_operation()?;
            let first = fields.next().ok_or("incompleteStatus")?;
            let (path, previous_path) = if status.starts_with(['R', 'C']) {
                (
                    fields.next().ok_or("incompleteStatus")?,
                    Some(first.to_owned()),
                )
            } else {
                (first, None)
            };
            if path == entry.path {
                return Ok(Some(HistoricalChange {
                    previous_path,
                    deleted: status == "D",
                }));
            }
        }
        Ok(None)
    }

    pub fn file_revision_diff(
        &self,
        revision: &str,
        file: &str,
        previous_path: Option<&str>,
        options: DiffOptions,
    ) -> Result<Diff> {
        validate_oid(revision)?;
        validate_file_path(file)?;
        if let Some(previous) = previous_path {
            validate_file_path(previous)?;
        }
        let paths: Vec<_> = std::iter::once(file)
            .chain(previous_path)
            .map(OsString::from)
            .collect();
        let mut git = self.diff_command();
        git.args([
            "--no-literal-pathspecs",
            "show",
            "--format=",
            "--first-parent",
            "--diff-merges=first-parent",
            "--patch",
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
        git.args([revision, "--"]).args(file_pathspecs(&paths)?);
        let mut diff = make_diff(options.execute(git, &[])?, false);
        let mut budget = IMAGE_TOTAL_LIMIT;
        diff.images = self.image_previews(ImageSource::Commit(revision), &paths, &mut budget)?;
        Ok(diff)
    }

    pub fn file_blame(&self, revision: &str, file: &str, page: usize) -> Result<FileBlame> {
        validate_oid(revision)?;
        validate_file_path(file)?;
        let tree = self.run([
            "--literal-pathspecs",
            "ls-tree",
            "-l",
            "-z",
            "--full-tree",
            revision,
            "--",
            file,
        ])?;
        if tree.truncated {
            return Err("tooMuchData".into());
        }
        let header = tree
            .bytes
            .split_inclusive(|byte| *byte == 0)
            .filter_map(|record| record.strip_suffix(&[0]))
            .find_map(|record| {
                let separator = record.iter().position(|byte| *byte == b'\t')?;
                (record[separator + 1..] == *file.as_bytes()).then_some(&record[..separator])
            })
            .ok_or("fileMissingAtRevision")?;
        let mut fields = std::str::from_utf8(header)
            .map_err(|_| "incompleteStatus")?
            .split_ascii_whitespace();
        let (Some(_), Some(kind), Some(object), Some(size), None) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            return Err("incompleteStatus".into());
        };
        if kind != "blob" {
            return Err("blameUnsupported".into());
        }
        validate_oid(object)?;
        let size = size.parse::<usize>().map_err(|_| "incompleteStatus")?;
        if size > OUTPUT_LIMIT {
            return Err("blameUnsupported".into());
        }
        let contents = self.run(["cat-file", "blob", object])?;
        if contents.truncated || contents.bytes.contains(&0) {
            return Err("blameUnsupported".into());
        }
        let text = std::str::from_utf8(&contents.bytes).map_err(|_| "blameUnsupported")?;
        let total_lines = text.lines().count();
        let start = page.checked_mul(BLAME_PAGE).ok_or("invalidGitPath")?;
        if start >= total_lines {
            return Ok(FileBlame {
                lines: vec![],
                page,
                page_size: BLAME_PAGE,
                total_lines,
                has_more: false,
            });
        }
        let end = (start + BLAME_PAGE).min(total_lines);
        let output = self.run([
            "--literal-pathspecs",
            "blame",
            "--line-porcelain",
            "--encoding=UTF-8",
            "--no-textconv",
            "-L",
            &format!("{},{}", start + 1, end),
            revision,
            "--",
            file,
        ])?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        let lines = parse_blame(&output.bytes)?;
        Ok(FileBlame {
            lines,
            total_lines,
            page,
            page_size: BLAME_PAGE,
            has_more: end < total_lines,
        })
    }
}

fn parse_history(
    bytes: &[u8],
    file: &str,
    limit: usize,
    mut merge_change: impl FnMut(&mut FileRevision) -> Result<bool>,
) -> Result<(FileHistory, usize)> {
    let text = std::str::from_utf8(bytes).map_err(|_| "pathEncoding")?;
    let mut fields = text.split('\0').peekable();
    let mut path = file.to_owned();
    let mut commits = Vec::new();
    let mut scanned = 0;
    while let Some(id) = fields.next() {
        check_operation()?;
        let id = id.trim_start_matches('\n');
        if id.is_empty() {
            continue;
        }
        validate_oid(id)?;
        scanned += 1;
        let mut next = || {
            fields
                .next()
                .ok_or_else(|| GitError::from("incompleteStatus"))
        };
        let commit = Commit {
            id: id.into(),
            short_id: next()?.into(),
            parents: next()?
                .split_ascii_whitespace()
                .map(str::to_owned)
                .collect(),
            subject: next()?.into(),
            author: next()?.into(),
            date: next()?.into(),
            email: next()?.into(),
        };
        let mut entry = FileRevision {
            commit,
            path: path.clone(),
            previous_path: None,
            deleted: false,
        };
        let merge = entry.commit.parents.len() > 1;
        let mut touches_path = false;
        while let Some(status) = fields.peek().copied() {
            let status = status.trim_start_matches('\n');
            if status.is_empty() {
                fields.next();
                continue;
            }
            if validate_oid(status).is_ok() {
                break;
            }
            fields.next();
            let first = fields.next().ok_or("incompleteStatus")?;
            // Combined records have one result path even for rename statuses.
            // Their first-parent metadata comes from an independent tree diff.
            if merge {
                continue;
            } else if status.starts_with(['R', 'C']) {
                let second = fields.next().ok_or("incompleteStatus")?;
                if second == path {
                    touches_path = true;
                    entry.path = second.into();
                    entry.previous_path = Some(first.into());
                    path = first.into();
                }
            } else if first == path {
                touches_path = true;
                entry.deleted = status == "D";
            }
        }
        if merge {
            touches_path = merge_change(&mut entry)?;
        }
        if touches_path {
            commits.push(entry);
            if commits.len() > limit {
                break;
            }
        }
    }
    let has_more = commits.len() > limit;
    commits.truncate(limit);
    Ok((FileHistory { commits, has_more }, scanned))
}

fn parse_blame(bytes: &[u8]) -> Result<Vec<BlameLine>> {
    let text = std::str::from_utf8(bytes).map_err(|_| "blameUnsupported")?;
    let mut records = text.split_inclusive('\n');
    let mut lines = Vec::new();
    while let Some(header) = records.next() {
        let mut fields = header.split_ascii_whitespace();
        let id = fields.next().ok_or("incompleteStatus")?;
        validate_oid(id)?;
        let mut line = BlameLine {
            id: id.into(),
            author: String::new(),
            email: String::new(),
            timestamp: 0,
            summary: String::new(),
            original_line: fields
                .next()
                .and_then(|value| value.parse().ok())
                .ok_or("incompleteStatus")?,
            line: fields
                .next()
                .and_then(|value| value.parse().ok())
                .ok_or("incompleteStatus")?,
            text: String::new(),
        };
        let mut complete = false;
        for record in records.by_ref() {
            let record = record.strip_suffix('\n').unwrap_or(record);
            if let Some(value) = record.strip_prefix('\t') {
                line.text = value.into();
                complete = true;
                break;
            }
            if let Some(value) = record.strip_prefix("author ") {
                line.author = value.into();
            }
            if let Some(value) = record.strip_prefix("author-mail ") {
                line.email = value.trim_matches(['<', '>']).into();
            }
            if let Some(value) = record.strip_prefix("author-time ") {
                line.timestamp = value.parse().map_err(|_| "incompleteStatus")?;
            }
            if let Some(value) = record.strip_prefix("summary ") {
                line.summary = value.into();
            }
        }
        if !complete {
            return Err("incompleteStatus".into());
        }
        lines.push(line);
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{commit_file, repo};
    use super::*;

    #[test]
    fn submodule_reviews_ignore_terminal_diff_preferences_without_changing_work() {
        let (_source_dir, source) = repo();
        let first = commit_file(&source, "source.txt", "first\n", "First child commit");
        let second = commit_file(&source, "source.txt", "second\n", "Second child commit");
        let (dir, repo) = repo();
        commit_file(&repo, "a.txt", "one\n", "Base");
        std::fs::write(
            dir.path().join(".gitmodules"),
            "[submodule \"module\"]\n\tpath = module\n\turl = https://example.invalid/module.git\n\tignore = all\n",
        )
        .unwrap();
        repo.run(["add", "--", ".gitmodules"]).unwrap();
        repo.run([
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{first},module"),
        ])
        .unwrap();
        repo.run(["commit", "--no-gpg-sign", "-m", "Add module"])
            .unwrap();
        let before = repo.text(["rev-parse", "HEAD"]).unwrap();
        repo.run([
            "update-index",
            "--cacheinfo",
            &format!("160000,{second},module"),
        ])
        .unwrap();
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        repo.run(["add", "--", "a.txt"]).unwrap();
        repo.run(["commit", "--no-gpg-sign", "-m", "Update module"])
            .unwrap();
        let target = repo.text(["rev-parse", "HEAD"]).unwrap();
        std::fs::write(dir.path().join("a.txt"), "staged draft\n").unwrap();
        repo.run(["add", "--", "a.txt"]).unwrap();
        std::fs::write(dir.path().join("a.txt"), "working draft\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        let entries = || {
            std::fs::read_dir(dir.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect::<std::collections::BTreeSet<_>>()
        };
        let original_entries = entries();
        repo.run(["config", "diff.ignoreSubmodules", "all"])
            .unwrap();
        for display in ["log", "diff"] {
            repo.run(["config", "diff.submodule", display]).unwrap();
            let config_path = repo.git_dir().unwrap().join("config");
            let config = std::fs::read(&config_path).unwrap();
            let history = repo.file_history(&target, "module", 100).unwrap();
            assert_eq!(history.commits.len(), 2);
            assert_eq!(history.commits[0].commit.id, target);
            assert_eq!(history.commits[1].commit.id, before);
            let comparison = repo.compare(&before, &target, false).unwrap();
            let file = comparison
                .files
                .iter()
                .find(|file| file.path == "module")
                .unwrap();
            for patch in [
                repo.history_diff(&target, DiffOptions::default()).unwrap(),
                repo.history_diff(
                    &target,
                    DiffOptions {
                        parent: Some(1),
                        ..Default::default()
                    },
                )
                .unwrap(),
                repo.file_revision_diff(&target, "module", None, DiffOptions::default())
                    .unwrap(),
                repo.compare_file(&before, &target, &file.id, DiffOptions::default())
                    .unwrap(),
            ] {
                assert!(
                    patch.text.contains("diff --git a/module b/module\n"),
                    "{}",
                    patch.text
                );
                assert!(patch
                    .text
                    .contains(&format!("-Subproject commit {first}\n")));
                assert!(patch
                    .text
                    .contains(&format!("+Subproject commit {second}\n")));
                assert!(!patch.text.contains("Submodule module"));
            }
            assert_eq!(std::fs::read(&config_path).unwrap(), config);
        }
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), target);
        assert_eq!(std::fs::read(&index_path).unwrap(), index);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("a.txt")).unwrap(),
            "working draft\n"
        );
        assert_eq!(entries(), original_entries);
    }

    #[test]
    fn file_history_excludes_replacement_directory_changes_without_losing_older_renames() {
        use crate::git::{with_operation, Cancellation};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let (dir, repo) = repo();
        let old = "old[notes].txt";
        let file = "검색[entry]";
        let child = format!("{file}/child.txt");
        let first = commit_file(&repo, old, "original file\n", "Original file");
        repo.run(["mv", "--", old, file]).unwrap();
        let renamed = commit_file(&repo, file, "original file\n", "Rename file");
        repo.run(["--literal-pathspecs", "rm", "--", file]).unwrap();
        std::fs::create_dir(dir.path().join(file)).unwrap();
        let removed = commit_file(
            &repo,
            &child,
            "directory child\n",
            "Replace file with folder",
        );
        let mut folder_tip = removed.clone();
        for index in 0..6 {
            folder_tip = commit_file(
                &repo,
                &child,
                &format!("unrelated child update {index}\n"),
                "Unrelated child edit",
            );
        }
        repo.run(["--literal-pathspecs", "rm", "--", &child])
            .unwrap();
        let recreated = commit_file(&repo, file, "recreated file\n", "Recreate file");
        let latest = commit_file(&repo, file, "latest file\n", "Edit file");
        std::fs::write(dir.path().join(file), "staged draft\n").unwrap();
        repo.run(["--literal-pathspecs", "add", "--", file])
            .unwrap();
        std::fs::write(dir.path().join(file), "working draft\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        for (tip, expected) in [
            (
                &latest,
                vec![&latest, &recreated, &removed, &renamed, &first],
            ),
            (&folder_tip, vec![&removed, &renamed, &first]),
        ] {
            for limit in [100, 1, 2, 3, 4, 5] {
                let history = repo.file_history(tip, file, limit).unwrap();
                assert_eq!(history.commits.len(), limit.min(expected.len()));
                assert_eq!(history.has_more, limit < expected.len());
                for (entry, &id) in history.commits.iter().zip(&expected) {
                    assert_eq!(&entry.commit.id, id);
                    assert_eq!(entry.path, if id == &first { old } else { file });
                    assert_eq!(entry.deleted, id == &removed);
                    assert_eq!(
                        entry.previous_path.as_deref(),
                        (id == &renamed).then_some(old)
                    );
                }
            }
        }
        let cancelled = Arc::new(Cancellation::default());
        let stop = cancelled.clone();
        let started = Arc::new(AtomicUsize::new(0));
        let commands = started.clone();
        let result = with_operation(
            cancelled,
            move |percent| {
                if percent == 0 && commands.fetch_add(1, Ordering::SeqCst) == 1 {
                    stop.cancel();
                }
            },
            || repo.file_history(&latest, file, 2),
        );
        assert!(result.is_err_and(|error| error.key == "operationInterrupted"));
        assert_eq!(started.load(Ordering::SeqCst), 2);
        assert_eq!(std::fs::read(index_path).unwrap(), index);
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), latest);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(file)).unwrap(),
            "working draft\n"
        );
    }

    #[test]
    fn includes_merge_resolutions_once_and_keeps_both_parent_histories() {
        use crate::git::{with_operation, Cancellation};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };

        let (dir, repo) = repo();
        let file = "검색[notes].txt";
        let base = commit_file(&repo, file, "base\n", "Base");
        let branch = repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap();
        repo.run(["checkout", "-b", "topic"]).unwrap();
        let side = commit_file(&repo, file, "side\n", "Side edit");
        repo.run(["checkout", &branch]).unwrap();
        let main = commit_file(&repo, file, "main\n", "Main edit");
        assert!(repo
            .run(["merge", "--no-ff", "--no-commit", "topic"])
            .is_err());
        assert!(repo
            .status()
            .unwrap()
            .files
            .iter()
            .any(|file| file.conflict));
        std::fs::write(dir.path().join(file), "resolved in merge\n").unwrap();
        repo.run(["--literal-pathspecs", "add", "--", file])
            .unwrap();
        repo.run(["commit", "--no-gpg-sign", "-m", "Resolve in merge"])
            .unwrap();
        let merge = repo.text(["rev-parse", "HEAD"]).unwrap();
        std::fs::write(dir.path().join(file), "staged draft\n").unwrap();
        repo.run(["--literal-pathspecs", "add", "--", file])
            .unwrap();
        std::fs::write(dir.path().join(file), "working draft\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        for preference in ["off", "separate", "combined"] {
            repo.run(["config", "log.diffMerges", preference]).unwrap();
            for limit in [1, 3, 4, 100] {
                let history = repo.file_history(&merge, file, limit).unwrap();
                assert_eq!(history.commits[0].commit.id, merge);
                assert_eq!(
                    history.commits[0].commit.parents,
                    [main.as_str(), side.as_str()]
                );
                assert_eq!(history.commits.len(), limit.min(4));
                assert_eq!(history.has_more, limit < 4);
                if limit >= 4 {
                    let ids: std::collections::HashSet<_> = history
                        .commits
                        .iter()
                        .map(|entry| &entry.commit.id)
                        .collect();
                    assert_eq!(ids, [&merge, &main, &side, &base].into_iter().collect());
                }
                assert!(history.commits.iter().all(|entry| entry.path == file));
            }
            assert_eq!(repo.text(["config", "log.diffMerges"]).unwrap(), preference);
        }
        let patch = repo
            .file_revision_diff(&merge, file, None, DiffOptions::default())
            .unwrap();
        assert!(patch.text.contains("-main\n"));
        assert!(patch.text.contains("+resolved in merge\n"));
        let blame = repo.file_blame(&merge, file, 0).unwrap();
        assert_eq!(blame.lines.len(), 1);
        assert_eq!(blame.lines[0].id, merge);
        assert_eq!(blame.lines[0].text, "resolved in merge");
        let cancelled = Arc::new(Cancellation::default());
        let stop = cancelled.clone();
        let started = Arc::new(AtomicUsize::new(0));
        let commands = started.clone();
        let result = with_operation(
            cancelled,
            move |percent| {
                if percent == 0 && commands.fetch_add(1, Ordering::SeqCst) == 1 {
                    stop.cancel();
                }
            },
            || repo.file_history(&merge, file, 1),
        );
        assert!(result.is_err_and(|error| error.key == "operationInterrupted"));
        assert_eq!(started.load(Ordering::SeqCst), 2);
        assert_eq!(std::fs::read(index_path).unwrap(), index);
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), merge);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(file)).unwrap(),
            "working draft\n"
        );
    }

    #[test]
    fn merge_resolution_metadata_does_not_redirect_rename_following_to_the_first_parent() {
        let (dir, repo) = repo();
        let old = "old[notes].txt";
        let file = "새 이름.txt";
        let tail = "unchanged line\n".repeat(10);
        commit_file(&repo, old, &format!("base\n{tail}"), "Base");
        let branch = repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap();
        repo.run(["checkout", "-b", "topic"]).unwrap();
        repo.run(["mv", "--", old, file]).unwrap();
        let renamed = commit_file(&repo, file, &format!("base\n{tail}"), "Rename on side");
        let side = commit_file(&repo, file, &format!("side\n{tail}"), "Side edit");
        repo.run(["checkout", &branch]).unwrap();
        commit_file(&repo, old, &format!("main\n{tail}"), "Main edit");
        assert!(repo
            .run(["merge", "--no-ff", "--no-commit", "topic"])
            .is_err());
        assert!(repo
            .status()
            .unwrap()
            .files
            .iter()
            .any(|file| file.conflict));
        std::fs::write(dir.path().join(file), format!("resolved\n{tail}")).unwrap();
        repo.run(["--literal-pathspecs", "add", "--", file])
            .unwrap();
        repo.run(["commit", "--no-gpg-sign", "-m", "Merge resolution"])
            .unwrap();
        let merge = repo.text(["rev-parse", "HEAD"]).unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        let history = repo.file_history(&merge, file, 100).unwrap();
        assert!(history.commits.iter().any(|entry| entry.commit.id == side));
        let entry = &history.commits[0];
        assert_eq!(entry.commit.id, merge);
        assert_eq!(entry.path, file);
        assert_eq!(entry.previous_path.as_deref(), Some(old));
        let rename = history
            .commits
            .iter()
            .find(|entry| entry.commit.id == renamed)
            .unwrap();
        assert_eq!(rename.path, file);
        assert_eq!(rename.previous_path.as_deref(), Some(old));
        assert!(history.commits.iter().all(|entry| !entry.deleted));
        let patch = repo
            .file_revision_diff(
                &merge,
                file,
                entry.previous_path.as_deref(),
                DiffOptions::default(),
            )
            .unwrap();
        assert!(patch.text.contains("-main\n"));
        assert!(patch.text.contains("+resolved\n"));
        assert!(patch.text.contains("rename from old[notes].txt"));
        assert_eq!(std::fs::read(index_path).unwrap(), index);
    }

    #[test]
    fn excludes_merges_that_only_change_children_of_a_replacement_directory() {
        let (dir, repo) = repo();
        let file = "entry";
        let child = "entry/notes.txt";
        let base = commit_file(&repo, file, "original file\n", "Original file");
        repo.run(["rm", "--", file]).unwrap();
        std::fs::create_dir(dir.path().join(file)).unwrap();
        let removed = commit_file(&repo, child, "base child\n", "Replace file with directory");
        let branch = repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap();
        repo.run(["checkout", "-b", "topic"]).unwrap();
        commit_file(&repo, child, "side\n", "Side child edit");
        repo.run(["checkout", &branch]).unwrap();
        commit_file(&repo, child, "main\n", "Main child edit");
        assert!(repo
            .run(["merge", "--no-ff", "--no-commit", "topic"])
            .is_err());
        assert!(repo
            .status()
            .unwrap()
            .files
            .iter()
            .any(|file| file.conflict));
        std::fs::write(dir.path().join(child), "resolved child\n").unwrap();
        repo.run(["add", "--", child]).unwrap();
        repo.run(["commit", "--no-gpg-sign", "-m", "Resolve child"])
            .unwrap();
        let merge = repo.text(["rev-parse", "HEAD"]).unwrap();
        for limit in [1, 2, 100] {
            let history = repo.file_history(&merge, file, limit).unwrap();
            assert_eq!(history.commits.len(), limit.min(2));
            assert_eq!(history.has_more, limit < 2);
            assert_eq!(history.commits[0].commit.id, removed);
            assert!(history.commits[0].deleted);
            if limit >= 2 {
                assert_eq!(history.commits[1].commit.id, base);
                assert!(!history.commits[1].deleted);
            }
            assert!(history.commits.iter().all(|entry| entry.path == file));
        }
    }

    #[test]
    fn follows_renames_and_loads_the_historical_path() {
        let (_dir, repo) = repo();
        let first = commit_file(&repo, "old name.txt", "one\ntwo\n", "Original");
        repo.run(["mv", "old name.txt", "새 이름.txt"]).unwrap();
        let renamed = commit_file(&repo, "새 이름.txt", "one\ntwo\n", "Rename");
        let latest = commit_file(&repo, "새 이름.txt", "one\nchanged\n", "Edit");
        let history = repo.file_history(&latest, "새 이름.txt", 100).unwrap();
        assert_eq!(history.commits.len(), 3);
        assert_eq!(history.commits[0].commit.id, latest);
        assert_eq!(history.commits[1].commit.id, renamed);
        assert_eq!(
            history.commits[1].previous_path.as_deref(),
            Some("old name.txt")
        );
        assert_eq!(history.commits[2].path, "old name.txt");
        let limited = repo.file_history(&latest, "새 이름.txt", 1).unwrap();
        assert_eq!(limited.commits.len(), 1);
        assert!(limited.has_more);
        let blame = repo.file_blame(&latest, "새 이름.txt", 0).unwrap();
        assert_eq!(blame.lines[0].id, first);
        assert_eq!(blame.lines[1].id, latest);
        assert_eq!(blame.lines[1].text, "changed");
        assert_eq!(blame.lines[0].email, "diffinch@example.invalid");
        let patch = repo
            .file_revision_diff(
                &renamed,
                "새 이름.txt",
                Some("old name.txt"),
                DiffOptions::default(),
            )
            .unwrap();
        assert!(patch.text.contains("rename from old name.txt"));
        assert_eq!(
            repo.file_blame(&first, "old name.txt", 0)
                .unwrap()
                .lines
                .len(),
            2
        );
    }

    #[test]
    fn handles_deleted_files_literal_paths_and_empty_files() {
        let (_dir, repo) = repo();
        let first = commit_file(&repo, "[name].txt", "original\n", "Add literal path");
        commit_file(&repo, "n.txt", "not this file\n", "Other file");
        let empty = commit_file(&repo, "empty.txt", "", "Empty");
        assert!(repo
            .file_blame(&empty, "empty.txt", 0)
            .unwrap()
            .lines
            .is_empty());
        repo.run(["rm", "--", "[name].txt"]).unwrap();
        let deleted = commit_file(&repo, "n.txt", "not this file\n", "Delete literal path");
        let history = repo.file_history(&deleted, "[name].txt", 100).unwrap();
        assert_eq!(history.commits.len(), 2);
        assert!(history.commits[0].deleted);
        assert_eq!(history.commits[1].commit.id, first);
        assert!(repo
            .file_revision_diff(&deleted, "[name].txt", None, DiffOptions::default())
            .unwrap()
            .text
            .contains("-original"));
        let catalog = repo.file_catalog("HEAD").unwrap();
        assert_eq!(catalog.revision, deleted);
        assert_eq!(catalog.files, vec!["empty.txt", "n.txt"]);
        assert!(repo
            .file_history(&deleted, "missing.txt", 100)
            .unwrap()
            .commits
            .is_empty());
        for file in [
            "../outside",
            "/absolute",
            ".git/config",
            "folder/../../file",
        ] {
            assert!(repo.file_history(&deleted, file, 100).is_err());
        }
    }

    #[test]
    fn rejects_non_file_blame_targets_and_reports_absent_paths_without_changing_work() {
        let (dir, repo) = repo();
        let base = commit_file(&repo, "notes.txt", "base\n", "Base");
        std::fs::create_dir(dir.path().join("folder")).unwrap();
        commit_file(&repo, "folder/child.txt", "child\n", "Add folder");
        for (file, oid) in [
            ("module[local]", base.as_str()),
            ("module[absent]", &"f".repeat(40)),
        ] {
            repo.run([
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{oid},{file}"),
            ])
            .unwrap();
        }
        repo.run(["commit", "--no-gpg-sign", "-m", "Add submodules"])
            .unwrap();
        let revision = repo.text(["rev-parse", "HEAD"]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "staged draft\n").unwrap();
        repo.run(["add", "--", "notes.txt"]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "working draft\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        for path in ["module[local]", "module[absent]", "folder"] {
            assert!(
                repo.file_blame(&revision, path, 0)
                    .is_err_and(|error| error.key == "blameUnsupported"),
                "{path}"
            );
        }
        for path in ["missing.txt", "folder/missing.txt", "folder/"] {
            assert!(
                repo.file_blame(&revision, path, 0)
                    .is_err_and(|error| error.key == "fileMissingAtRevision"),
                "{path}"
            );
        }
        assert_eq!(std::fs::read(index_path).unwrap(), index);
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), revision);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "working draft\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn blame_reads_the_committed_symlink_text_without_following_its_working_target() {
        use std::os::unix::fs::symlink;
        let (dir, repo) = repo();
        commit_file(&repo, "notes.txt", "safe text\n", "Base");
        let link = dir.path().join("link[notes]");
        symlink("notes.txt", &link).unwrap();
        repo.run(["--literal-pathspecs", "add", "--", "link[notes]"])
            .unwrap();
        repo.run(["commit", "--no-gpg-sign", "-m", "Add link"])
            .unwrap();
        let revision = repo.text(["rev-parse", "HEAD"]).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("outside.txt");
        std::fs::write(&target, "outside contents\n").unwrap();
        std::fs::remove_file(&link).unwrap();
        symlink(&target, &link).unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        let blame = repo.file_blame(&revision, "link[notes]", 0).unwrap();
        assert_eq!(blame.total_lines, 1);
        assert_eq!(blame.lines.len(), 1);
        assert_eq!(blame.lines[0].text, "notes.txt");
        assert_eq!(blame.lines[0].id, revision);
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            "outside contents\n"
        );
        assert_eq!(std::fs::read(index_path).unwrap(), index);
    }

    #[test]
    fn pages_blame_without_losing_lines_and_rejects_binary_content() {
        let (_dir, repo) = repo();
        let contents = (0..650)
            .map(|index| format!("line {index}\n"))
            .collect::<String>();
        let id = commit_file(&repo, "large.txt", &contents, "Many lines");
        let first = repo.file_blame(&id, "large.txt", 0).unwrap();
        let second = repo.file_blame(&id, "large.txt", 1).unwrap();
        let last = repo.file_blame(&id, "large.txt", 2).unwrap();
        let beyond = repo.file_blame(&id, "large.txt", 3).unwrap();
        for page in [&first, &second, &last, &beyond] {
            assert_eq!(page.page_size, BLAME_PAGE);
        }
        assert!(beyond.lines.is_empty());
        assert_eq!(first.lines.len(), 300);
        assert_eq!(second.lines[0].line, 301);
        assert_eq!(last.lines.len(), 50);
        assert_eq!(last.lines.last().unwrap().line, 650);
        assert_eq!(last.total_lines, 650);
        assert!(!last.has_more);
        let binary = commit_file(&repo, "binary", "a\0b", "Binary");
        assert!(repo
            .file_blame(&binary, "binary", 0)
            .is_err_and(|error| error.key == "blameUnsupported"));
    }

    #[test]
    fn inspects_existing_revisions_from_an_unborn_branch_without_changing_work() {
        let (dir, repo) = repo();
        let tip = commit_file(&repo, "notes.txt", "committed line\n", "Existing history");
        let branch = repo.text(["symbolic-ref", "HEAD"]).unwrap();
        repo.run(["tag", "release", &tip]).unwrap();
        repo.run(["switch", "--orphan", "empty"]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "staged draft\n").unwrap();
        repo.run(["add", "--", "notes.txt"]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "unsaved draft\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        for reference in [branch.as_str(), "release", tip.as_str()] {
            let catalog = repo.file_catalog(reference).unwrap();
            assert_eq!(catalog.revision, tip);
            assert_eq!(catalog.files, ["notes.txt"]);
            let history = repo
                .file_history(&catalog.revision, "notes.txt", 100)
                .unwrap();
            assert_eq!(history.commits.len(), 1);
            assert_eq!(history.commits[0].commit.id, tip);
            assert_eq!(
                repo.file_blame(&catalog.revision, "notes.txt", 0)
                    .unwrap()
                    .lines[0]
                    .text,
                "committed line"
            );
            assert!(repo
                .file_revision_diff(&catalog.revision, "notes.txt", None, DiffOptions::default())
                .unwrap()
                .text
                .contains("+committed line"));
        }
        assert_eq!(
            repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap(),
            "empty"
        );
        assert!(repo.status().unwrap().head.is_none());
        assert_eq!(std::fs::read(&index_path).unwrap(), index);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "unsaved draft\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn preserves_tabs_newlines_and_option_like_names() {
        let (_dir, repo) = repo();
        let name = "--odd\tname\n.txt";
        let id = commit_file(&repo, name, "hello\n", "Unusual path");
        assert_eq!(repo.file_catalog(&id).unwrap().files, vec![name]);
        assert_eq!(
            repo.file_history(&id, name, 100).unwrap().commits[0].path,
            name
        );
        assert_eq!(
            repo.file_blame(&id, name, 0).unwrap().lines[0].text,
            "hello"
        );
    }
}
