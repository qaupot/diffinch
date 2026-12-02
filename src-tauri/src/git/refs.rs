use super::{process::execute, trim_line, GitError, Repo, Result};
use std::ffi::OsStr;

// These strings can become Git action targets; lossy decoding would change
// their identity, including into another valid name containing U+FFFD.
pub(super) fn reference_text(bytes: &[u8]) -> Result<&str> {
    std::str::from_utf8(bytes).map_err(|_| "referenceEncoding".into())
}

impl Repo {
    pub(super) fn ref_text(
        &self,
        args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    ) -> Result<String> {
        let output = self.run(args)?;
        if output.truncated {
            return Err("tooMuchData".into());
        }
        Ok(reference_text(trim_line(&output.bytes))?.to_owned())
    }

    pub(super) fn check_ref(&self, prefix: &str, name: &str) -> Result<()> {
        if name.is_empty() || name.starts_with('-') || name.trim() != name {
            return Err("invalidGitName".into());
        }
        self.run(["check-ref-format", &format!("{prefix}{name}")])?;
        Ok(())
    }

    pub(super) fn branch_target(&self, name: &str, remote: bool) -> Result<String> {
        self.check_ref("refs/heads/", name)?;
        let prefix = if remote { "refs/remotes" } else { "refs/heads" };
        let target = format!("{prefix}/{name}");
        if self
            .run(["show-ref", "--verify", "--quiet", &target])
            .is_ok()
        {
            return Ok(target);
        }
        Err(GitError::new("missingBranch", name))
    }

    pub(super) fn check_reference_tip(
        &self,
        reference: &str,
        expected: &str,
        stale: &'static str,
    ) -> Result<()> {
        validate_oid(expected)?;
        let mut inspect = self.command();
        inspect.args([
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            reference,
        ]);
        let current = execute(inspect, &[1], None)?;
        if current.truncated {
            return Err("tooMuchData".into());
        }
        if !trim_line(&current.bytes).eq_ignore_ascii_case(expected.as_bytes()) {
            return Err(stale.into());
        }
        Ok(())
    }

    pub(super) fn commit_target(&self, id: &str) -> Result<String> {
        validate_oid(id)?;
        self.text([
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{id}^{{commit}}"),
        ])
    }

    pub(super) fn check_stash(&self, id: &str, tip: &str) -> Result<()> {
        validate_stash(id)?;
        validate_oid(tip)?;
        let current = self.text(["rev-parse", "--verify", "--end-of-options", id])?;
        if current != tip {
            return Err("staleStash".into());
        }
        Ok(())
    }

    pub(super) fn switch(&self, name: &str, remote: bool) -> Result<()> {
        self.check_ref("refs/heads/", name)?;
        if remote {
            let target = format!("refs/remotes/{name}");
            self.run(["switch", "--track", "--", &target])?;
        } else {
            self.run(["switch", "--no-guess", "--", name])?;
        }
        Ok(())
    }
}

pub(super) fn validate_oid(id: &str) -> Result<()> {
    if matches!(id.len(), 40 | 64) && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("invalidCommitId".into())
    }
}

pub(super) fn validate_stash(id: &str) -> Result<()> {
    let index = id
        .strip_prefix("stash@{")
        .and_then(|part| part.strip_suffix('}'));
    if index
        .is_some_and(|index| !index.is_empty() && index.bytes().all(|byte| byte.is_ascii_digit()))
    {
        Ok(())
    } else {
        Err("invalidStash".into())
    }
}

#[cfg(test)]
mod tests {
    use crate::git::tests::{commit_file, repo};
    use crate::git::{model::Action, RepositoryInspectionRequest};
    use std::fs;

    #[test]
    fn branch_deletion_rejects_a_moved_merged_branch_or_removed_review_target() {
        for removed in [false, true] {
            let (dir, repo) = repo();
            let initial = commit_file(&repo, "notes", "Base", "Base");
            repo.run(["branch", "reviewed", &initial]).unwrap();
            let head = commit_file(&repo, "notes", "Next", "Next");
            if removed {
                repo.run(["branch", "--delete", "reviewed"]).unwrap();
            } else {
                repo.run(["branch", "--force", "reviewed", &head]).unwrap();
                repo.run(["config", "branch.reviewed.description", "Keep this branch"])
                    .unwrap();
            }
            fs::write(dir.path().join("notes"), "Uncommitted work").unwrap();
            let git_dir = repo.git_dir().unwrap();
            let index = fs::read(git_dir.join("index")).unwrap();
            let config = fs::read(git_dir.join("config")).unwrap();
            let request = serde_json::from_value(serde_json::json!({
                "kind": "deleteBranch", "name": "reviewed", "tip": initial,
            }))
            .unwrap();
            assert!(repo
                .action(request)
                .is_err_and(|error| error.key == "staleBranch"));
            if removed {
                assert!(repo
                    .run(["show-ref", "--verify", "refs/heads/reviewed"])
                    .is_err());
            } else {
                assert_eq!(
                    repo.text(["rev-parse", "refs/heads/reviewed"]).unwrap(),
                    head
                );
            }
            assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
            assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
            assert_eq!(fs::read(git_dir.join("config")).unwrap(), config);
            assert_eq!(
                fs::read_to_string(dir.path().join("notes")).unwrap(),
                "Uncommitted work"
            );
        }
    }

    #[test]
    fn reviewed_branch_deletion_retains_git_merge_worktree_and_config_rules() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes", "Base", "Base");
        repo.run(["branch", "merged"]).unwrap();
        repo.run(["config", "branch.merged.description", "Remove with branch"])
            .unwrap();
        repo.run(["switch", "-c", "unmerged"]).unwrap();
        let unmerged = commit_file(&repo, "notes", "Unmerged", "Unmerged");
        repo.run(["branch", "upstream"]).unwrap();
        repo.run(["switch", "main"]).unwrap();
        let linked = tempfile::tempdir().unwrap();
        let checkout = linked.path().join("checkout");
        repo.run([
            "worktree",
            "add",
            "-b",
            "occupied",
            checkout.to_str().unwrap(),
        ])
        .unwrap();
        fs::write(dir.path().join("notes"), "Uncommitted work").unwrap();
        let git_dir = repo.git_dir().unwrap();
        let index = fs::read(git_dir.join("index")).unwrap();
        let config = fs::read(git_dir.join("config")).unwrap();
        for (name, tip) in [
            ("main", &head),
            ("unmerged", &unmerged),
            ("occupied", &head),
        ] {
            assert!(repo
                .action(Action::DeleteBranch {
                    name: name.into(),
                    tip: tip.clone(),
                })
                .is_err());
            assert_eq!(
                repo.text(["rev-parse", &format!("refs/heads/{name}")])
                    .unwrap(),
                *tip
            );
            assert_eq!(fs::read(git_dir.join("config")).unwrap(), config);
        }
        assert_eq!(
            repo.action(Action::DeleteBranch {
                name: "merged".into(),
                tip: head.clone(),
            })
            .unwrap(),
            "branchDeleted"
        );
        assert!(repo
            .run(["show-ref", "--verify", "refs/heads/merged"])
            .is_err());
        assert!(repo
            .run(["config", "--get", "branch.merged.description"])
            .is_err());
        // Git permits deleting a branch merged into its upstream even when
        // that commit is not reachable from the currently checked-out branch.
        repo.run(["branch", "--set-upstream-to=upstream", "unmerged"])
            .unwrap();
        assert_eq!(
            repo.action(Action::DeleteBranch {
                name: "unmerged".into(),
                tip: unmerged.clone(),
            })
            .unwrap(),
            "branchDeleted"
        );
        assert_eq!(
            repo.text(["rev-parse", "refs/heads/upstream"]).unwrap(),
            unmerged
        );
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
        assert_eq!(
            fs::read_to_string(dir.path().join("notes")).unwrap(),
            "Uncommitted work"
        );
    }

    #[test]
    fn branch_deletion_requires_a_full_reviewed_tip() {
        for value in [
            serde_json::json!({"kind": "deleteBranch", "name": "reviewed"}),
            serde_json::json!({"kind": "deleteBranch", "name": "reviewed", "tip": null}),
        ] {
            assert!(serde_json::from_value::<Action>(value).is_err());
        }
        let (_dir, repo) = repo();
        let head = commit_file(&repo, "notes", "Base", "Base");
        repo.run(["branch", "reviewed"]).unwrap();
        for tip in [
            "HEAD".into(),
            "refs/heads/reviewed".into(),
            String::new(),
            "--all".into(),
            head[..7].into(),
            "0".repeat(40),
            "0".repeat(64),
        ] {
            assert!(repo
                .action(Action::DeleteBranch {
                    name: "reviewed".into(),
                    tip
                })
                .is_err());
            assert_eq!(
                repo.text(["rev-parse", "refs/heads/reviewed"]).unwrap(),
                head
            );
        }
    }

    #[test]
    fn tag_deletion_rejects_retargeting_annotation_changes_and_removal() {
        for change in ["lightweight", "annotation", "removed"] {
            let (dir, repo) = repo();
            let initial = commit_file(&repo, "notes", "Base", "Base");
            repo.run(["tag", "--no-sign", "unrelated", &initial])
                .unwrap();
            if change == "annotation" {
                repo.run([
                    "tag",
                    "--no-sign",
                    "-a",
                    "reviewed",
                    "-m",
                    "Original annotation",
                    &initial,
                ])
                .unwrap();
            } else {
                repo.run(["tag", "--no-sign", "reviewed", &initial])
                    .unwrap();
            }
            let reviewed = repo.text(["rev-parse", "refs/tags/reviewed"]).unwrap();
            let head = commit_file(&repo, "notes", "Next", "Next");
            match change {
                "annotation" => {
                    repo.run([
                        "tag",
                        "--no-sign",
                        "-f",
                        "-a",
                        "reviewed",
                        "-m",
                        "Changed annotation",
                        &initial,
                    ])
                    .unwrap();
                }
                "removed" => {
                    repo.run(["tag", "--delete", "reviewed"]).unwrap();
                }
                _ => {
                    repo.run(["tag", "--no-sign", "-f", "reviewed", &head])
                        .unwrap();
                }
            }
            let current = (change != "removed")
                .then(|| repo.text(["rev-parse", "refs/tags/reviewed"]).unwrap());
            fs::write(dir.path().join("notes"), "Uncommitted work").unwrap();
            let git_dir = repo.git_dir().unwrap();
            let index = fs::read(git_dir.join("index")).unwrap();
            let config = fs::read(git_dir.join("config")).unwrap();
            let request = serde_json::from_value(serde_json::json!({
                "kind": "deleteTag", "name": "reviewed", "objectId": reviewed,
            }))
            .unwrap();

            assert!(
                repo.action(request)
                    .is_err_and(|error| error.key == "staleTag"),
                "{change}"
            );

            match current {
                Some(current) => assert_eq!(
                    repo.text(["rev-parse", "refs/tags/reviewed"]).unwrap(),
                    current
                ),
                None => assert!(repo
                    .run(["show-ref", "--verify", "refs/tags/reviewed"])
                    .is_err()),
            }
            assert_eq!(
                repo.text(["rev-parse", "refs/tags/unrelated"]).unwrap(),
                initial
            );
            assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
            assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
            assert_eq!(fs::read(git_dir.join("config")).unwrap(), config);
            assert_eq!(
                fs::read_to_string(dir.path().join("notes")).unwrap(),
                "Uncommitted work"
            );
        }
    }

    #[test]
    fn tag_list_keeps_raw_objects_for_reviewed_deletion_and_peeled_graph_targets() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes", "Base", "Base");
        repo.run(["tag", "--no-sign", "lightweight", &head])
            .unwrap();
        repo.run([
            "tag",
            "--no-sign",
            "-a",
            "annotated",
            "-m",
            "Annotation",
            &head,
        ])
        .unwrap();
        repo.run([
            "tag",
            "--no-sign",
            "-a",
            "nested",
            "-m",
            "Nested annotation",
            "refs/tags/annotated",
        ])
        .unwrap();
        let tree = repo.text(["rev-parse", "HEAD^{tree}"]).unwrap();
        let blob = repo.text(["rev-parse", "HEAD:notes"]).unwrap();
        repo.run(["tag", "--no-sign", "tree", &tree]).unwrap();
        repo.run(["tag", "--no-sign", "blob", &blob]).unwrap();
        repo.run(["symbolic-ref", "refs/tags/symbolic", "refs/heads/main"])
            .unwrap();
        repo.run(["pack-refs", "--all"]).unwrap();
        fs::write(dir.path().join("notes"), "Uncommitted work").unwrap();
        let git_dir = repo.git_dir().unwrap();
        let index = fs::read(git_dir.join("index")).unwrap();
        let tags = repo.tags().unwrap();
        assert_eq!(tags.len(), 6);
        for tag in tags {
            let reference = format!("refs/tags/{}", tag.name);
            let raw = repo.text(["rev-parse", &reference]).unwrap();
            assert_eq!(serde_json::to_value(&tag).unwrap()["objectId"], raw);
            assert_eq!(
                tag.tip,
                match tag.name.as_str() {
                    "tree" => &tree,
                    "blob" => &blob,
                    _ => &head,
                }
                .to_owned()
            );
            let request = serde_json::from_value(serde_json::json!({
                "kind": "deleteTag", "name": tag.name, "objectId": raw,
            }))
            .unwrap();
            assert_eq!(repo.action(request).unwrap(), "tagDeleted");
            assert!(repo.run(["show-ref", "--verify", &reference]).is_err());
            assert_eq!(repo.text(["rev-parse", "refs/heads/main"]).unwrap(), head);
        }
        assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
        assert_eq!(
            fs::read_to_string(dir.path().join("notes")).unwrap(),
            "Uncommitted work"
        );
    }

    #[test]
    fn tag_deletion_requires_an_exact_object_id_at_the_request_boundary() {
        for value in [
            serde_json::json!({"kind": "deleteTag", "name": "reviewed"}),
            serde_json::json!({"kind": "deleteTag", "name": "reviewed", "objectId": null}),
        ] {
            assert!(serde_json::from_value::<Action>(value).is_err());
        }
    }

    #[test]
    fn tag_deletion_rejects_revision_expressions_and_zero_ids_without_changes() {
        let (dir, repo) = repo();
        let head = commit_file(&repo, "notes", "Base", "Base");
        repo.run(["tag", "--no-sign", "reviewed"]).unwrap();
        fs::write(dir.path().join("notes"), "Uncommitted work").unwrap();
        let index = fs::read(repo.git_dir().unwrap().join("index")).unwrap();
        for object_id in [
            "HEAD".to_owned(),
            "refs/tags/reviewed".to_owned(),
            String::new(),
            "--all".to_owned(),
            head[..7].to_owned(),
            "0".repeat(40),
            "0".repeat(64),
        ] {
            assert!(repo
                .action(Action::DeleteTag {
                    name: "reviewed".into(),
                    object_id
                })
                .is_err());
            assert_eq!(
                repo.text(["rev-parse", "refs/tags/reviewed"]).unwrap(),
                head
            );
        }
        assert_eq!(
            fs::read(repo.git_dir().unwrap().join("index")).unwrap(),
            index
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("notes")).unwrap(),
            "Uncommitted work"
        );
    }

    #[cfg(unix)]
    #[test]
    fn reviewed_tag_deletion_preserves_reference_transaction_hook_vetoes() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, repo) = repo();
        let head = commit_file(&repo, "notes", "Base", "Base");
        repo.run(["tag", "--no-sign", "reviewed"]).unwrap();
        let hooks = repo.git_dir().unwrap().join("tag-delete-hooks");
        fs::create_dir(&hooks).unwrap();
        let hook = hooks.join("reference-transaction");
        fs::write(&hook, "#!/bin/sh\nif test \"$1\" = prepared; then\n  printf 'veto\\n' > .git/tag-hook-ran\n  exit 1\nfi\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        repo.run(["config", "core.hooksPath", hooks.to_str().unwrap()])
            .unwrap();
        let request = || Action::DeleteTag {
            name: "reviewed".into(),
            object_id: head.clone(),
        };
        assert!(repo.action(request()).is_err());
        assert_eq!(
            fs::read_to_string(repo.git_dir().unwrap().join("tag-hook-ran")).unwrap(),
            "veto\n"
        );
        assert_eq!(
            repo.text(["rev-parse", "refs/tags/reviewed"]).unwrap(),
            head
        );
        fs::remove_file(hook).unwrap();
        assert_eq!(repo.action(request()).unwrap(), "tagDeleted");
        assert!(repo
            .run(["show-ref", "--verify", "refs/tags/reviewed"])
            .is_err());
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), head);
    }

    fn packed_names(prefix: &str, tip: &str) -> Vec<u8> {
        let mut packed = b"# pack-refs with: peeled fully-peeled \n".to_vec();
        for name in [
            b"same\xff".as_slice(),
            b"same\xfe",
            "same\u{fffd}".as_bytes(),
        ] {
            packed.extend_from_slice(format!("{tip} {prefix}").as_bytes());
            packed.extend_from_slice(name);
            packed.push(b'\n');
        }
        packed
    }

    #[test]
    fn snapshots_reject_unrepresentable_branch_and_tag_names_without_changing_work() {
        for prefix in ["refs/heads/", "refs/remotes/origin/", "refs/tags/"] {
            let (_dir, repo) = repo();
            let tip = commit_file(&repo, "notes.txt", "base\n", "Base");
            let git_dir = repo.git_dir().unwrap();
            let packed = packed_names(prefix, &tip);
            fs::write(git_dir.join("packed-refs"), &packed).unwrap();
            fs::write(repo.root().join("notes.txt"), "unsaved\n").unwrap();
            let index = fs::read(git_dir.join("index")).unwrap();
            let head = fs::read(git_dir.join("HEAD")).unwrap();
            let result = repo.snapshot();
            assert_eq!(
                result.as_ref().err().map(|error| error.key),
                Some("referenceEncoding"),
                "{prefix}"
            );
            assert_eq!(fs::read(git_dir.join("packed-refs")).unwrap(), packed);
            assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
            assert_eq!(fs::read(git_dir.join("HEAD")).unwrap(), head);
            assert_eq!(
                fs::read_to_string(repo.root().join("notes.txt")).unwrap(),
                "unsaved\n"
            );
        }
    }

    #[test]
    fn current_branch_encoding_cannot_alias_a_different_branch_with_the_same_tip() {
        let (_dir, repo) = repo();
        let tip = commit_file(&repo, "notes.txt", "base\n", "Base");
        let git_dir = repo.git_dir().unwrap();
        fs::write(
            git_dir.join("packed-refs"),
            packed_names("refs/heads/", &tip),
        )
        .unwrap();
        let head = b"ref: refs/heads/same\xff\n";
        fs::write(git_dir.join("HEAD"), head).unwrap();
        let index = fs::read(git_dir.join("index")).unwrap();
        let result = repo.status();
        assert_eq!(
            result.as_ref().err().map(|error| error.key),
            Some("referenceEncoding")
        );
        assert_eq!(fs::read(git_dir.join("HEAD")).unwrap(), head);
        assert_eq!(fs::read(git_dir.join("index")).unwrap(), index);
    }

    #[test]
    fn remote_listing_rejects_unrepresentable_refs_before_they_become_deletion_targets() {
        let (_dir, repo) = repo();
        let tip = commit_file(&repo, "notes.txt", "base\n", "Base");
        let remote = crate::git::tests::bare_remote();
        let url = remote.path().to_str().unwrap();
        repo.run(["remote", "add", "origin", url]).unwrap();
        repo.run(["push", "origin", "HEAD:refs/heads/main"])
            .unwrap();
        for (prefix, kind) in [
            ("refs/heads/", crate::git::RemoteRefKind::Branch),
            ("refs/tags/", crate::git::RemoteRefKind::Tag),
        ] {
            let packed = packed_names(prefix, &tip);
            fs::write(remote.path().join("packed-refs"), &packed).unwrap();
            let result = repo.remote_refs("origin", kind);
            assert_eq!(
                result.as_ref().err().map(|error| error.key),
                Some("referenceEncoding"),
                "{prefix}"
            );
            assert_eq!(fs::read(remote.path().join("packed-refs")).unwrap(), packed);
        }
    }

    #[test]
    fn unrepresentable_remote_names_cannot_alias_an_available_remote() {
        let (_dir, repo) = repo();
        commit_file(&repo, "notes.txt", "base\n", "Base");
        let config_path = repo.git_dir().unwrap().join("config");
        let mut config = fs::read(&config_path).unwrap();
        config.extend_from_slice(b"\n[remote \"origin\xff\"]\n\turl = ./unused-remote\n");
        fs::write(&config_path, &config).unwrap();
        assert_eq!(
            repo.tracked_remote("origin\u{fffd}")
                .err()
                .map(|error| error.key),
            Some("referenceEncoding")
        );
        assert_eq!(
            repo.snapshot().err().map(|error| error.key),
            Some("referenceEncoding")
        );
        assert_eq!(fs::read(&config_path).unwrap(), config);
    }

    #[test]
    fn push_leases_reject_unrepresentable_remote_names_even_with_a_valid_tracking_ref() {
        let (_dir, repo) = repo();
        let tip = commit_file(&repo, "notes.txt", "base\n", "Base");
        repo.run(["update-ref", "refs/remotes/tracking/main", &tip])
            .unwrap();
        let config_path = repo.git_dir().unwrap().join("config");
        let mut config = fs::read(&config_path).unwrap();
        config.extend_from_slice(b"\n[remote \"origin\xff\"]\n\turl = ./unused-remote\n\tfetch = +refs/heads/*:refs/remotes/tracking/*\n[branch \"main\"]\n\tremote = origin\xff\n\tmerge = refs/heads/main\n");
        fs::write(&config_path, &config).unwrap();
        let status = repo.status().unwrap();
        assert_eq!(status.upstream.as_deref(), Some("tracking/main"));
        assert_eq!(
            repo.push_lease(&status).err().map(|error| error.key),
            Some("referenceEncoding")
        );
        assert_eq!(fs::read(&config_path).unwrap(), config);
        assert_eq!(repo.text(["rev-parse", "HEAD"]).unwrap(), tip);
    }

    #[test]
    fn valid_unicode_reference_names_remain_exact_across_snapshots_sync_and_remote_listings() {
        let (_dir, repo) = repo();
        let tip = commit_file(&repo, "notes.txt", "base\n", "Base");
        let branch = "feature/한글\u{fffd}";
        let tag = "release/日本語\u{fffd}";
        let remote_name = "origin\u{fffd}";
        repo.run(["branch", branch]).unwrap();
        repo.action(Action::SwitchBranch {
            name: branch.into(),
            remote: false,
        })
        .unwrap();
        repo.run(["tag", tag]).unwrap();
        let remote = crate::git::tests::bare_remote();
        repo.run([
            "remote",
            "add",
            remote_name,
            remote.path().to_str().unwrap(),
        ])
        .unwrap();
        repo.run([
            "push",
            remote_name,
            "HEAD:refs/heads/main",
            &format!("refs/tags/{tag}"),
        ])
        .unwrap();
        repo.run(["config", &format!("branch.{branch}.remote"), remote_name])
            .unwrap();
        repo.run([
            "config",
            &format!("branch.{branch}.merge"),
            "refs/heads/main",
        ])
        .unwrap();
        fs::write(repo.root().join("notes.txt"), "unsaved\n").unwrap();
        let index_path = repo.git_dir().unwrap().join("index");
        let index = fs::read(&index_path).unwrap();
        let snapshot = repo.snapshot().unwrap();
        assert_eq!(snapshot.status.branch.as_deref(), Some(branch));
        assert!(snapshot
            .branches
            .iter()
            .any(|entry| entry.name == branch && entry.current && entry.tip == tip));
        assert!(snapshot
            .tags
            .iter()
            .any(|entry| entry.name == tag && entry.tip == tip));
        assert!(snapshot
            .remotes
            .iter()
            .any(|entry| entry.name == remote_name));
        let lease = snapshot.push_lease.unwrap();
        assert_eq!(lease.branch, branch);
        assert_eq!(lease.remote, remote_name);
        assert_eq!(lease.target, "refs/heads/main");
        let sync = repo
            .inspect_repository(RepositoryInspectionRequest::Sync {
                incoming: false,
                limit: 10,
            })
            .unwrap();
        assert_eq!(
            serde_json::to_value(sync).unwrap()["data"]["reference"],
            format!("refs/remotes/{remote_name}/main")
        );
        let tags = repo
            .remote_refs(remote_name, crate::git::RemoteRefKind::Tag)
            .unwrap();
        assert_eq!(tags.refs.len(), 1);
        assert_eq!(tags.refs[0].name, tag);
        assert_eq!(tags.refs[0].tip, tip);
        assert_eq!(fs::read(&index_path).unwrap(), index);
        assert_eq!(
            fs::read_to_string(repo.root().join("notes.txt")).unwrap(),
            "unsaved\n"
        );
    }
}
