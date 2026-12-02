use super::{
    extensions::{ToolKind, ToolState},
    model::{Commit, Comparison, Diff, DiffOptions},
    process::{check_operation, execute},
    refs::validate_oid,
    remotes::redact_git_output,
    string, Repo, Result,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RepositoryInspectionRequest {
    Comparison {
        base: String,
        target: String,
        from_merge_base: bool,
    },
    Sync {
        incoming: bool,
        limit: usize,
    },
    Reflog {
        reference: String,
        limit: usize,
    },
    Diff {
        id: String,
        options: DiffOptions,
    },
    Tools {
        tool: ToolKind,
    },
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum RepositoryInspectionResult {
    Comparison(Comparison),
    Sync(RepositoryTimeline),
    Reflog(RepositoryTimeline),
    Diff(Diff),
    Tools(ToolState),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryTimeline {
    entries: Vec<TimelineEntry>,
    reference: String,
    has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEntry {
    commit: Commit,
    selector: Option<String>,
    message: Option<String>,
    event_date: Option<String>,
}

impl Repo {
    pub fn inspect_repository(
        &self,
        request: RepositoryInspectionRequest,
    ) -> Result<RepositoryInspectionResult> {
        match request {
            RepositoryInspectionRequest::Comparison {
                base,
                target,
                from_merge_base,
            } => self
                .compare(&base, &target, from_merge_base)
                .map(RepositoryInspectionResult::Comparison),
            RepositoryInspectionRequest::Sync { incoming, limit } => {
                let head = self.resolve_comparison_ref("HEAD")?;
                let tip = self.resolve_comparison_ref("@{upstream}")?;
                let reference =
                    self.ref_text(["rev-parse", "--symbolic-full-name", "@{upstream}"])?;
                let range = if incoming {
                    format!("{head}..{tip}")
                } else {
                    format!("{tip}..{head}")
                };
                self.timeline(&range, &reference, false, limit)
                    .map(RepositoryInspectionResult::Sync)
            }
            RepositoryInspectionRequest::Reflog { reference, limit } => {
                if reference != "HEAD" {
                    if !reference.starts_with("refs/heads/") {
                        return Err("invalidReviewReference".into());
                    }
                    self.run(["check-ref-format", &reference])?;
                }
                if reference == "HEAD" {
                    // Git cannot walk an unborn HEAD's reflog. Checking the ref
                    // itself avoids scanning working files or reading the index.
                    let mut head = self.command();
                    head.args([
                        "rev-parse",
                        "--verify",
                        "--quiet",
                        "--end-of-options",
                        "HEAD",
                    ]);
                    if execute(head, &[1], None)?.bytes.is_empty() {
                        return Ok(RepositoryInspectionResult::Reflog(RepositoryTimeline {
                            entries: vec![],
                            reference,
                            has_more: false,
                        }));
                    }
                }
                self.resolve_comparison_ref(&reference)?;
                self.timeline(&reference, &reference, true, limit)
                    .map(RepositoryInspectionResult::Reflog)
            }
            RepositoryInspectionRequest::Diff { id, options } => {
                validate_oid(&id)?;
                self.history_diff(&id, options)
                    .map(RepositoryInspectionResult::Diff)
            }
            RepositoryInspectionRequest::Tools { tool } => {
                check_operation()?;
                let state = self.repository_tools(tool);
                // Availability probes can intentionally absorb a failed command.
                // Cancellation must never become an empty list or missing tool.
                check_operation()?;
                state.map(RepositoryInspectionResult::Tools)
            }
        }
    }

    fn timeline(
        &self,
        root: &str,
        reference: &str,
        reflog: bool,
        limit: usize,
    ) -> Result<RepositoryTimeline> {
        let limit = limit.clamp(1, 2000);
        let log = self.timeline_log(root, reflog, reflog, limit)?;
        let fields: Vec<_> = log.split_terminator('\0').collect();
        let (records, remaining) = fields.as_chunks::<9>();
        if !remaining.is_empty() {
            return Err("gitOutput".into());
        }
        // --date changes %gD into a timestamp. A separate indexed walk supplies
        // the real selectors, which can have gaps when objects were pruned.
        let indexed = if reflog && !records.is_empty() {
            self.timeline_log(&format!("{reference}@{{0}}"), true, false, limit)?
        } else {
            String::new()
        };
        let selectors = if reflog {
            reflog_selectors(records, &indexed, reference)?
        } else {
            vec![]
        };
        let mut entries: Vec<_> = records
            .iter()
            .enumerate()
            .map(|(index, f)| {
                let (selector, event_date) = if reflog {
                    // %aI/%cI are commit dates, not reference event dates.
                    let date = f[7]
                        .rsplit_once("@{")
                        .and_then(|(_, date)| date.strip_suffix('}'))
                        .ok_or("gitOutput")?;
                    (Some(selectors[index].to_owned()), Some(date.to_owned()))
                } else {
                    (None, None)
                };
                Ok(TimelineEntry {
                    commit: Commit {
                        id: f[0].into(),
                        short_id: f[1].into(),
                        parents: f[2].split_ascii_whitespace().map(str::to_owned).collect(),
                        subject: f[3].into(),
                        author: f[4].into(),
                        date: f[5].into(),
                        email: f[6].into(),
                    },
                    selector,
                    message: reflog.then(|| redact_git_output(f[8])),
                    event_date,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let has_more = entries.len() > limit;
        entries.truncate(limit);
        Ok(RepositoryTimeline {
            entries,
            reference: reference.into(),
            has_more,
        })
    }

    fn timeline_log(&self, root: &str, reflog: bool, dates: bool, limit: usize) -> Result<String> {
        let mut args = vec![
            "log",
            "--no-show-signature",
            "--no-notes",
            "--no-patch",
            "-z",
        ];
        if reflog {
            args.push("--walk-reflogs");
        } else {
            args.push("--topo-order");
        }
        if dates {
            args.push("--date=iso-strict");
        }
        args.push("--format=%H%x00%h%x00%P%x00%s%x00%an%x00%aI%x00%ae%x00%gD%x00%gs");
        let count = format!("--max-count={}", limit + 1);
        args.extend([&count, root, "--"]);
        let output = self.run(args)?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        Ok(string(&output.bytes))
    }
}

fn reflog_selectors<'a>(
    records: &[[&str; 9]],
    indexed: &'a str,
    reference: &str,
) -> Result<Vec<&'a str>> {
    let fields: Vec<_> = indexed.split_terminator('\0').collect();
    let (index_records, remaining) = fields.as_chunks::<9>();
    if !remaining.is_empty() {
        return Err("gitOutput".into());
    }
    if records.len() != index_records.len() {
        return Err("reviewChanged".into());
    }
    let prefix = format!("{reference}@{{");
    records
        .iter()
        .zip(index_records)
        .map(|(dated, indexed)| {
            if dated
                .iter()
                .enumerate()
                .any(|(field, value)| field != 7 && *value != indexed[field])
            {
                return Err("reviewChanged".into());
            }
            indexed[7]
                .strip_prefix(&prefix)
                .and_then(|value| value.strip_suffix('}'))
                .and_then(|value| value.parse::<usize>().ok())
                .ok_or("gitOutput")?;
            Ok(indexed[7])
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::tests::{commit_file, repo};

    fn data(result: RepositoryInspectionResult) -> RepositoryTimeline {
        match result {
            RepositoryInspectionResult::Sync(data) | RepositoryInspectionResult::Reflog(data) => {
                data
            }
            _ => panic!("expected timeline"),
        }
    }

    #[test]
    fn tool_inspections_preserve_cancellation_even_without_a_git_process() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes.txt", "before\n", "Before");
        std::fs::write(dir.path().join("notes.txt"), "unsaved\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        for tool in [ToolKind::Submodules, ToolKind::Subtrees, ToolKind::Lfs] {
            let cancelled = std::sync::Arc::new(crate::git::Cancellation::default());
            cancelled.cancel();
            let result = crate::git::with_operation(
                cancelled,
                |_| {},
                || repo.inspect_repository(RepositoryInspectionRequest::Tools { tool }),
            );
            assert!(result.is_err_and(|error| error.key == "operationInterrupted"));
        }
        assert_eq!(std::fs::read(&index_path).unwrap(), index);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "unsaved\n"
        );
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
    }

    #[test]
    fn tool_inspection_cancellation_is_not_reported_as_missing_lfs() {
        let (_dir, repo) = repo();
        let cancelled = std::sync::Arc::new(crate::git::Cancellation::default());
        let signal = cancelled.clone();
        let result = crate::git::with_operation(
            cancelled,
            move |_| signal.cancel(),
            || {
                repo.inspect_repository(RepositoryInspectionRequest::Tools {
                    tool: ToolKind::Lfs,
                })
            },
        );
        assert!(result.is_err_and(|error| error.key == "operationInterrupted"));
    }

    #[test]
    fn tool_inspections_leave_working_edits_and_the_index_unchanged() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes.txt", "before\n", "Before");
        std::fs::write(dir.path().join("notes.txt"), "unsaved\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = std::fs::read(&index_path).unwrap();
        for (tool, expected) in [
            (ToolKind::Submodules, "submodules"),
            (ToolKind::Subtrees, "subtrees"),
            (ToolKind::Lfs, "lfs"),
        ] {
            let value = serde_json::to_value(
                repo.inspect_repository(RepositoryInspectionRequest::Tools { tool })
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(value["kind"], "tools");
            assert_eq!(value["data"]["kind"], expected);
            assert_eq!(std::fs::read(&index_path).unwrap(), index);
        }
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "unsaved\n"
        );
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
    }

    #[test]
    fn previews_diverged_upstream_without_changing_work_or_fetching() {
        let (dir, repo) = repo();
        let base = commit_file(&repo, "notes.txt", "base", "Base");
        let branch = repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap();
        repo.run([
            "remote",
            "add",
            "origin",
            "https://example.invalid/repo.git",
        ])
        .unwrap();
        repo.run(["checkout", "-b", "incoming"]).unwrap();
        let incoming = commit_file(&repo, "notes.txt", "incoming", "Incoming");
        repo.run(["update-ref", "refs/remotes/origin/main", &incoming])
            .unwrap();
        repo.run(["checkout", &branch]).unwrap();
        let outgoing = commit_file(&repo, "notes.txt", "outgoing", "Outgoing");
        repo.run(["config", &format!("branch.{branch}.remote"), "origin"])
            .unwrap();
        repo.run([
            "config",
            &format!("branch.{branch}.merge"),
            "refs/heads/main",
        ])
        .unwrap();
        std::fs::write(dir.path().join("notes.txt"), "unsaved").unwrap();
        let status = repo
            .run(["--no-optional-locks", "status", "--porcelain=v2"])
            .unwrap()
            .bytes;
        for (incoming_direction, expected) in [(true, &incoming), (false, &outgoing)] {
            let list = data(
                repo.inspect_repository(RepositoryInspectionRequest::Sync {
                    incoming: incoming_direction,
                    limit: 100,
                })
                .unwrap(),
            );
            assert_eq!(list.entries.len(), 1);
            assert_eq!(&list.entries[0].commit.id, expected);
            assert_ne!(list.entries[0].commit.id, base);
            assert!(!list.has_more);
            assert_eq!(list.reference, "refs/remotes/origin/main");
            assert!(list.entries[0].selector.is_none());
        }
        assert_eq!(
            repo.run(["--no-optional-locks", "status", "--porcelain=v2"])
                .unwrap()
                .bytes,
            status
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "unsaved"
        );
        assert!(!repo.git_dir().unwrap().join("FETCH_HEAD").exists());
    }

    #[test]
    fn reflog_reads_unreachable_commits_and_limits_entries() {
        let (_dir, repo) = repo();
        let base = commit_file(&repo, "notes.txt", "base", "Base");
        let lost = commit_file(&repo, "notes.txt", "lost", "Café\tupdate");
        repo.run(["reset", "--hard", &base]).unwrap();
        repo.run(["config", "i18n.logOutputEncoding", "ISO-8859-1"])
            .unwrap();
        let list = data(
            repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                reference: "HEAD".into(),
                limit: 1,
            })
            .unwrap(),
        );
        assert!(list.has_more);
        assert_eq!(list.entries.len(), 1);
        assert_eq!(list.entries[0].commit.id, base);
        assert!(list.entries[0].message.as_ref().unwrap().contains("reset:"));
        let list = data(
            repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                reference: "HEAD".into(),
                limit: 100,
            })
            .unwrap(),
        );
        assert!(list
            .entries
            .iter()
            .any(|entry| entry.commit.id == lost && entry.commit.subject == "Café\tupdate"));
        match repo
            .inspect_repository(RepositoryInspectionRequest::Diff {
                id: lost,
                options: DiffOptions::default(),
            })
            .unwrap()
        {
            RepositoryInspectionResult::Diff(diff) => assert!(diff.text.contains("+lost")),
            _ => panic!("expected diff"),
        }
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), base);
    }

    #[test]
    fn handles_unborn_head_and_rejects_revision_options() {
        let (_dir, repo) = repo();
        assert!(data(
            repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                reference: "HEAD".into(),
                limit: 100
            })
            .unwrap()
        )
        .entries
        .is_empty());
        for reference in ["--all", "refs/heads/../bad", "refs/tags/tag", "HEAD~1"] {
            assert!(repo
                .inspect_repository(RepositoryInspectionRequest::Reflog {
                    reference: reference.into(),
                    limit: 100
                })
                .is_err());
        }
        assert!(repo
            .inspect_repository(RepositoryInspectionRequest::Diff {
                id: "--output=unwanted".into(),
                options: DiffOptions::default()
            })
            .is_err());
    }

    #[test]
    fn reflog_reports_reference_event_time_separately_from_commit_author_time() {
        let (_dir, repo) = repo();
        let base = commit_file(&repo, "notes.txt", "base", "Base");
        commit_file(&repo, "notes.txt", "next", "Next");
        let mut reset = repo.command();
        reset.env("GIT_COMMITTER_DATE", "2030-04-05T06:07:08+09:00");
        reset.args(["reset", "--hard", &base]);
        super::super::execute(reset, &[], None).unwrap();
        let list = data(
            repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                reference: "HEAD".into(),
                limit: 2,
            })
            .unwrap(),
        );
        let first = &list.entries[0];
        assert_eq!(
            first.event_date.as_deref(),
            Some("2030-04-05T06:07:08+09:00")
        );
        assert_ne!(
            first.event_date.as_deref(),
            Some(first.commit.date.as_str())
        );
        assert_eq!(first.selector.as_deref(), Some("HEAD@{0}"));
        assert_eq!(list.entries[1].selector.as_deref(), Some("HEAD@{1}"));
        assert_eq!(first.commit.id, base);
    }

    #[test]
    fn reflog_keeps_git_selectors_when_pruned_objects_leave_gaps() {
        let (dir, repo) = repo();
        let base = commit_file(&repo, "notes.txt", "base", "Base");
        let lost = commit_file(&repo, "notes.txt", "lost", "Lost");
        repo.run(["reset", "--hard", &base]).unwrap();
        std::fs::remove_file(
            repo.common_dir()
                .unwrap()
                .join("objects")
                .join(&lost[..2])
                .join(&lost[2..]),
        )
        .unwrap();
        repo.run(["config", "log.date", "iso-strict"]).unwrap();
        let branch = repo.text(["symbolic-ref", "HEAD"]).unwrap();
        let index = std::fs::read(repo.git_dir().unwrap().join("index")).unwrap();
        for reference in ["HEAD", branch.as_str()] {
            let list = data(
                repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                    reference: reference.into(),
                    limit: 100,
                })
                .unwrap(),
            );
            assert_eq!(list.entries.len(), 2);
            assert!(!list.has_more);
            assert_eq!(list.entries[0].selector, Some(format!("{reference}@{{0}}")));
            assert_eq!(list.entries[1].selector, Some(format!("{reference}@{{2}}")));
            for entry in list.entries {
                assert!(entry.event_date.is_some());
                assert_eq!(
                    repo.text(["rev-parse", entry.selector.as_deref().unwrap()])
                        .unwrap(),
                    entry.commit.id
                );
            }
        }
        assert_eq!(
            std::fs::read(repo.git_dir().unwrap().join("index")).unwrap(),
            index
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "base"
        );
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), base);
    }

    #[test]
    fn reflog_reads_refs_without_opening_or_repairing_the_working_index() {
        let (dir, repo) = repo();
        let index = repo.git_dir().unwrap().join("index");
        std::fs::write(&index, b"invalid index contents").unwrap();
        let request = || RepositoryInspectionRequest::Reflog {
            reference: "HEAD".into(),
            limit: 100,
        };
        assert!(data(repo.inspect_repository(request()).unwrap())
            .entries
            .is_empty());
        std::fs::remove_file(&index).unwrap();
        let tip = commit_file(&repo, "notes.txt", "base", "Base");
        std::fs::write(&index, b"invalid index contents").unwrap();
        let list = data(repo.inspect_repository(request()).unwrap());
        assert_eq!(list.entries.len(), 1);
        assert_eq!(list.entries[0].commit.id, tip);
        assert_eq!(std::fs::read(&index).unwrap(), b"invalid index contents");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "base"
        );
        assert!(!index.with_extension("lock").exists());
    }

    #[test]
    fn unborn_head_keeps_existing_logs_and_branch_reflogs_available() {
        let (_dir, repo) = repo();
        let tip = commit_file(&repo, "notes.txt", "base", "Base");
        let branch = repo.text(["symbolic-ref", "HEAD"]).unwrap();
        repo.run(["switch", "--orphan", "empty"]).unwrap();
        let log_path = repo.git_dir().unwrap().join("logs/HEAD");
        let log = std::fs::read(&log_path).unwrap();
        let list = data(
            repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                reference: "HEAD".into(),
                limit: 100,
            })
            .unwrap(),
        );
        assert!(list.entries.is_empty());
        let list = data(
            repo.inspect_repository(RepositoryInspectionRequest::Reflog {
                reference: branch,
                limit: 100,
            })
            .unwrap(),
        );
        assert_eq!(list.entries[0].commit.id, tip);
        assert_eq!(std::fs::read(&log_path).unwrap(), log);
        assert_eq!(
            repo.text(["symbolic-ref", "--short", "HEAD"]).unwrap(),
            "empty"
        );
    }

    #[test]
    fn rejects_mismatched_reflog_walks_after_a_reference_changes() {
        let (_dir, repo) = repo();
        commit_file(&repo, "notes.txt", "base", "Base");
        let dated = repo.timeline_log("HEAD", true, true, 100).unwrap();
        let fields: Vec<_> = dated.split_terminator('\0').collect();
        let records = fields.as_chunks::<9>().0;
        let indexed = repo.timeline_log("HEAD@{0}", true, false, 100).unwrap();
        assert_eq!(
            reflog_selectors(records, &indexed, "HEAD").unwrap(),
            ["HEAD@{0}"]
        );
        commit_file(&repo, "notes.txt", "next", "Next");
        for limit in [0, 100] {
            let indexed = repo.timeline_log("HEAD@{0}", true, false, limit).unwrap();
            assert!(reflog_selectors(records, &indexed, "HEAD")
                .is_err_and(|error| error.key == "reviewChanged"));
        }
    }
}
