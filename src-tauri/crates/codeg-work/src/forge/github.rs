//! GitHub REST reads for the workbench. Four hard-won rules are load-bearing
//! here (see `.docs/architecture/2026-08-17-Orca-GitHub-GitLab集成分析.md`):
//!
//! 1. The list comes from `/search/issues`, NOT `/repos/{o}/{r}/issues`. This
//!    is what github.com's own issue list is backed by, and the reason is
//!    pagination: `/issues` serves issues and pull requests from one feed with
//!    no way to ask for one kind, so splitting them client-side made every
//!    page sparse ("API page 3" was not "Issues page 3") and no total existed.
//!    `is:issue` / `is:pr` filters server-side and `total_count` comes back,
//!    which is what makes real page numbers possible.
//! 2. `/pulls` is still never an option for the PR tab: it silently ignores
//!    `assignee`/`labels` filters (HTTP 200, unfiltered rows).
//! 3. Search costs more than it looks: a SEPARATE 30-requests-per-minute quota
//!    (core is 5000/hour), and only the first [`SEARCH_RESULT_CAP`] results are
//!    reachable — the same ceiling github.com shows. `incomplete_results` means
//!    the query timed out and the page is partial; it is surfaced, not hidden.
//! 4. `assignee=@me` is a 422 on `/issues`; the literal login is resolved via
//!    `GET /user` (cached per api_base+account) and reused for the `assignee:`
//!    qualifier here.
//!
//! One limit is deliberately NOT worked around: `q` may not exceed 256
//! characters. Ten long label names plus a full-length text filter can pass it,
//! and GitHub answers 422 with a message that says exactly that — which is
//! surfaced. Silently dropping the last few qualifiers would instead show a
//! list that quietly ignores part of what the user asked for.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{LazyLock, RwLock};

use serde::Deserialize;

use super::auth::ResolvedAuth;
use super::{
    cap_diff_hunk, sanitize_web_url, scan_timestamp, truncate_chars, urlencode_query,
    validate_state_filter, ForgeApproveFailure, ForgeApproveResult, ForgeChangeDetail,
    ForgeChangedFile, ForgeChangedFileList, ForgeCheck, ForgeCheckCounts, ForgeCheckList,
    ForgeCheckState, ForgeCheckSummary, ForgeCheckSummaryList, ForgeCheckVerdict, ForgeComment,
    ForgeCommentList, ForgeError, ForgeFileStatus, ForgeIssueList, ForgeIssueRow, ForgeItemKind,
    ForgeLabel, ForgeLabelList, ForgeMergeMethod, ForgeMergeOptions, ForgeMergeStrategy,
    ForgePendingRun, ForgeProvider, ForgeReview, ForgeReviewActivity, ForgeReviewComment,
    ForgeReviewThread, ForgeReviewVerdict, ForgeStateAction, ForgeTab, ForgeWorkflowApproval,
    ListIssuesRequest, OpenItemsScan, ResolvedNewIssue, ScanCursor, APPROVE_AMBIGUOUS_I18N_KEY,
    APPROVE_FORBIDDEN_I18N_KEY, APPROVE_HEAD_CHANGED_I18N_KEY, APPROVE_NOT_OPEN_I18N_KEY, BODY_CAP,
    LABEL_PAGE_SIZE, SCAN_MAX_PAGES, SCAN_PAGE_SIZE,
};

/// How deep search pagination goes, per GitHub's documented limit. Beyond this
/// the API errors instead of paging, so `has_next` has to stop here — the same
/// ceiling the github.com issue list has.
pub const SEARCH_RESULT_CAP: i64 = 1000;

#[derive(Debug, Deserialize)]
struct SearchPage {
    #[serde(default)]
    total_count: i64,
    #[serde(default)]
    incomplete_results: bool,
    #[serde(default)]
    items: Vec<RawIssue>,
}

#[derive(Debug, Deserialize)]
struct RawIssue {
    number: i64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    draft: bool,
    /// Human comments; excludes the timeline's system events.
    #[serde(default)]
    comments: i64,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    user: Option<RawUser>,
    #[serde(default)]
    labels: Vec<RawLabel>,
    /// Presence of this key is what makes a search hit a pull request.
    #[serde(default)]
    pull_request: Option<RawPullRequestRef>,
    /// Set only on a PULL object — `PATCH /pulls/{n}` answers with one, where
    /// the merge stamp sits at the top level instead of under `pull_request`.
    /// An issue never carries it.
    #[serde(default)]
    merged_at: Option<String>,
}

impl RawIssue {
    /// One issue or pull, as the workbench row.
    ///
    /// `is_pr` is an ARGUMENT rather than `pull_request.is_some()`, because the
    /// two endpoints that answer with this shape disagree about it: a search
    /// hit for a pull request carries the `pull_request` key, and the pull
    /// object `PATCH /pulls/{n}` returns does not carry it at all. Deriving it
    /// would turn every state change on a pull request into a row that claims
    /// to be an issue — wrong glyph, wrong link, wrong comment collection.
    fn into_row(self, is_pr: bool) -> ForgeIssueRow {
        let merged = self.merged_at.is_some()
            || self
                .pull_request
                .as_ref()
                .is_some_and(|p| p.merged_at.is_some());
        let (author, author_avatar) = match self.user {
            Some(user) => (
                Some(user.login),
                user.avatar_url.as_deref().and_then(sanitize_web_url),
            ),
            None => (None, None),
        };
        ForgeIssueRow {
            is_pr,
            number: self.number,
            title: self.title,
            body: self.body.map(|b| truncate_chars(&b, BODY_CAP)),
            state: if merged {
                "merged".to_string()
            } else {
                self.state
            },
            draft: is_pr && self.draft,
            labels: self
                .labels
                .into_iter()
                .filter_map(|l| ForgeLabel::parse(l.name, l.color.as_deref()))
                .collect(),
            author,
            author_avatar,
            updated_at: self.updated_at,
            html_url: self.html_url,
            comments: self.comments,
        }
    }
}

#[derive(Debug, Deserialize)]
struct RawPullRequestRef {
    /// Set only once the pull request is merged. GitHub has no `merged` STATE
    /// — a merged pull request reports `state: "closed"` like any other — so
    /// this timestamp is the only thing that tells the two apart.
    #[serde(default)]
    merged_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawUser {
    login: String,
    /// Shipped with every list row, so the panel's author avatar costs no
    /// request of its own. Sanitized on the way out, never here.
    #[serde(default)]
    avatar_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawLabel {
    #[serde(default)]
    name: String,
    /// Six hex digits with NO leading `#` — GitHub's own spelling, which is
    /// why the normalizer accepts the hash rather than requiring it.
    #[serde(default)]
    color: Option<String>,
}

/// A label name as a quoted `label:` qualifier. Always quoted (names carry
/// spaces — `help wanted` — and an unquoted one would split into two terms),
/// with the two characters that end a quoted string escaped.
fn label_qualifier(name: &str) -> String {
    let escaped = name.replace('\\', "\\\\").replace('"', "\\\"");
    format!("label:\"{escaped}\"")
}

/// The user's free text, stripped of query SYNTAX.
///
/// The box is labelled "search title and description", so that is what it has
/// to do: typing `is:closed` must search for those words, not silently widen
/// the list to closed items. `:` and `"` are what form a qualifier and a
/// phrase, and a leading `-` is search's negation — all three go, and runs of
/// whitespace collapse so the result is a clean list of terms (ANDed, which is
/// what a filter box is expected to do).
fn search_terms(raw: &str) -> String {
    raw.split_whitespace()
        .map(|word| {
            word.trim_start_matches(['-', '+'])
                .replace([':', '"'], "")
        })
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The `q` value for one tab+filter combination.
///
/// Exactly ONE `repo:` qualifier, which is what keeps this immune to the
/// advanced-search change of 2025-09-04 (a space between MULTIPLE `repo:` /
/// `org:` / `user:` qualifiers flipped from OR to AND).
fn search_query(
    repo: &str,
    tab: ForgeTab,
    state: &str,
    assignee: Option<&str>,
    labels: &[String],
    search: Option<&str>,
) -> String {
    let mut q = format!(
        "repo:{repo} is:{}",
        match tab {
            ForgeTab::Issues => "issue",
            ForgeTab::Prs => "pr",
        }
    );
    // "all" is the absence of a state qualifier, not a value search understands.
    if state == "open" || state == "closed" {
        q.push_str(&format!(" state:{state}"));
    }
    if let Some(login) = assignee {
        q.push_str(&format!(" assignee:{login}"));
    }
    for label in labels {
        q.push(' ');
        q.push_str(&label_qualifier(label));
    }
    if let Some(raw) = search {
        let terms = search_terms(raw);
        if !terms.is_empty() {
            // Scope said out loud. Search's DEFAULT for free text is title,
            // body AND comments, while the box promises "title and
            // description" — without this qualifier a hit whose only match
            // lives in a comment appears with nothing in it to see, and
            // inflates the count and the page numbers with it. GitLab's
            // `search` already defaults to title+description; this is what
            // makes GitHub agree with it.
            q.push_str(" in:title,body ");
            q.push_str(&terms);
        }
    }
    q
}

pub async fn list_issues(
    conn_auth: &ResolvedAuth,
    req: &ListIssuesRequest,
) -> Result<ForgeIssueList, ForgeError> {
    let repo = super::normalize_repo(&req.owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {}", req.owner_repo)))?;
    validate_state_filter(&req.state)?;
    let (page, per_page) = req.clamped();

    let assignee = if req.assigned_me {
        Some(current_login(conn_auth).await?)
    } else {
        None
    };
    let mut q = search_query(
        &repo,
        req.tab,
        &req.state,
        assignee.as_deref(),
        &req.labels,
        req.search.as_deref(),
    );
    if req.review_requested_me {
        // A qualifier, so anywhere in `q` will do; the login is the one the
        // assignee filter uses (`@me` is not taken by every server version).
        let login = match assignee.as_deref() {
            Some(l) => l.to_string(),
            None => current_login(conn_auth).await?,
        };
        q.push_str(&format!(" review-requested:{login}"));
    }
    let url = format!(
        "{}/search/issues?q={}&advanced_search=true&sort={}&order={}&page={page}&per_page={per_page}",
        conn_auth.api_base,
        urlencode_query(&q),
        req.sort.field(),
        req.sort.direction(),
    );

    let page_data: SearchPage = api_get(conn_auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad search payload: {e}")))?;

    let is_pr = req.tab == ForgeTab::Prs;
    let rows = page_data
        .items
        .into_iter()
        .map(|r| r.into_row(is_pr))
        .collect();

    // Reachable rows, not matching rows: paging past the cap is an error at the
    // API, so a "next" that leads there would be a button into a failure — and
    // so would the numbered page that `total_count` alone implies, which is why
    // the ceiling travels with the page instead of staying local to `has_next`.
    let reachable = page_data.total_count.min(SEARCH_RESULT_CAP);
    Ok(ForgeIssueList {
        rows,
        page,
        per_page,
        total_count: Some(page_data.total_count),
        reachable_count: (page_data.total_count > SEARCH_RESULT_CAP).then_some(SEARCH_RESULT_CAP),
        has_next: i64::from(page) * i64::from(per_page) < reachable,
        incomplete: page_data.incomplete_results,
    })
}

/// Every OPEN item of the wanted kinds updated at or after `since` (every open
/// item when `None`) — what an auto-processing scan reads — starting from
/// where `from` says (a fresh cursor for a new window; the previous scan's
/// [`OpenItemsScan::resume`] to carry on with one cut short).
///
/// `/repos/{o}/{r}/issues`, NOT the search endpoint the workbench list uses,
/// and on purpose — rule 1 above is about PAGE NUMBERS for a person, which a
/// scan has no use for. What it needs is the opposite trade: the plain feed is
/// served from the primary store, so a scan a webhook set off seconds after an
/// issue was filed does find it (search's index trails writes); it filters by
/// `since` server-side; and it spends the core quota instead of search's
/// thirty a minute, which the user's own browsing needs. The feed mixes both
/// kinds — exactly what a scan of both wants — and the `pull_request` key,
/// reliable on this endpoint, splits them.
///
/// Newest-updated first: an item updated while the window is being read moves
/// to the front, so the rows behind it shift down and are read twice rather
/// than skipped (see [`ScanCursor`]).
pub async fn list_open_items(
    auth: &ResolvedAuth,
    owner_repo: &str,
    issues: bool,
    pulls: bool,
    since: Option<chrono::DateTime<chrono::Utc>>,
    from: &ScanCursor,
) -> Result<OpenItemsScan, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    let mut rows = Vec::new();
    let mut cursor = ScanCursor::default();
    if issues || pulls {
        super::scan_collection("feed", from, &mut cursor, &mut rows, SCAN_MAX_PAGES, |page| {
            let mut url = format!(
                "{}/repos/{repo}/issues?state=open&sort=updated&direction=desc\
                 &per_page={SCAN_PAGE_SIZE}&page={page}",
                auth.api_base
            );
            if let Some(since) = since {
                url.push_str(&format!("&since={}", urlencode_query(&scan_timestamp(since))));
            }
            async move {
                let response = api_get(auth, &url).await?;
                let has_next = has_next_link(response.headers());
                let raw: Vec<RawIssue> = response
                    .json()
                    .await
                    .map_err(|e| ForgeError::Network(format!("bad issues payload: {e}")))?;
                let kept = raw
                    .into_iter()
                    .filter_map(|item| {
                        let is_pr = item.pull_request.is_some();
                        ((is_pr && pulls) || (!is_pr && issues)).then(|| item.into_row(is_pr))
                    })
                    .collect();
                Ok((kept, has_next))
            }
        })
        .await?;
    }
    Ok(OpenItemsScan {
        rows,
        resume: cursor.has_more().then_some(cursor),
    })
}

/// The repository's labels, for the workbench's label filter.
///
/// `/repos/{o}/{r}/labels`, NOT a search endpoint: this runs on the core quota
/// (5000/hour), so opening the filter costs nothing against the 30-per-minute
/// budget the list itself lives on.
pub async fn list_labels(
    auth: &ResolvedAuth,
    owner_repo: &str,
) -> Result<ForgeLabelList, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    let url = format!("{}/repos/{repo}/labels?per_page={LABEL_PAGE_SIZE}", auth.api_base);
    let raw: Vec<RawLabel> = api_get(auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad labels payload: {e}")))?;
    // A full page means there may be more. Said out loud rather than silently
    // truncated: a filter list that stops at 100 otherwise reads as complete.
    let truncated = raw.len() >= LABEL_PAGE_SIZE;
    Ok(ForgeLabelList {
        labels: raw
            .into_iter()
            .filter_map(|l| ForgeLabel::parse(l.name, l.color.as_deref()))
            .collect(),
        truncated,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewPageInfo {
    #[serde(default)]
    has_next_page: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewActor {
    #[serde(default)]
    login: String,
    #[serde(default)]
    avatar_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewRef {
    #[serde(default)]
    id: String,
    #[serde(default)]
    database_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewNode {
    #[serde(default)]
    id: String,
    #[serde(default)]
    database_id: Option<i64>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    submitted_at: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    author: Option<GqlReviewActor>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewConnection {
    #[serde(default)]
    page_info: Option<GqlReviewPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GqlReviewNode>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewCommentNode {
    #[serde(default)]
    id: String,
    #[serde(default)]
    database_id: Option<i64>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    diff_hunk: Option<String>,
    #[serde(default)]
    author: Option<GqlReviewActor>,
    #[serde(default)]
    pull_request_review: Option<GqlReviewRef>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewCommentConnection {
    #[serde(default)]
    page_info: Option<GqlReviewPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GqlReviewCommentNode>>,
}

#[derive(Debug, Deserialize)]
struct GqlResolvedBy {
    #[serde(default)]
    login: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewThreadNode {
    #[serde(default)]
    id: String,
    #[serde(default)]
    is_resolved: bool,
    #[serde(default)]
    is_outdated: bool,
    #[serde(default)]
    resolved_by: Option<GqlResolvedBy>,
    #[serde(default)]
    path: String,
    #[serde(default)]
    line: Option<i64>,
    #[serde(default)]
    start_line: Option<i64>,
    #[serde(default)]
    original_line: Option<i64>,
    #[serde(default)]
    diff_side: Option<String>,
    #[serde(default)]
    comments: Option<GqlReviewCommentConnection>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlReviewThreadConnection {
    #[serde(default)]
    page_info: Option<GqlReviewPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GqlReviewThreadNode>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GqlPullReviews {
    #[serde(default)]
    reviews: Option<GqlReviewConnection>,
    #[serde(default)]
    review_threads: Option<GqlReviewThreadConnection>,
}

#[derive(Debug, Deserialize)]
struct RawGhReview {
    id: i64,
    #[serde(default)]
    user: Option<RawCommentUser>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    submitted_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawGhPullComment {
    id: i64,
    #[serde(default)]
    pull_request_review_id: Option<i64>,
    #[serde(default)]
    in_reply_to_id: Option<i64>,
    #[serde(default)]
    path: String,
    #[serde(default)]
    line: Option<i64>,
    #[serde(default)]
    start_line: Option<i64>,
    #[serde(default)]
    original_line: Option<i64>,
    #[serde(default)]
    side: Option<String>,
    #[serde(default)]
    diff_hunk: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    user: Option<RawCommentUser>,
}

fn gh_review_verdict(state: &str) -> Option<ForgeReviewVerdict> {
    match state {
        "APPROVED" => Some(ForgeReviewVerdict::Approved),
        "CHANGES_REQUESTED" => Some(ForgeReviewVerdict::ChangesRequested),
        "COMMENTED" => Some(ForgeReviewVerdict::Commented),
        "DISMISSED" => Some(ForgeReviewVerdict::Dismissed),
        _ => None,
    }
}

fn gh_diff_side(raw: Option<&str>) -> Option<String> {
    match raw {
        Some("LEFT") => Some("left".to_string()),
        Some("RIGHT") => Some("right".to_string()),
        _ => None,
    }
}

fn gql_id_or_db_id(database_id: Option<i64>, node_id: &str) -> Option<String> {
    database_id
        .map(|id| id.to_string())
        .or_else(|| (!node_id.is_empty()).then(|| node_id.to_string()))
}

const CHANGE_REVIEWS_QUERY: &str = "query($owner: String!, $name: String!, $number: Int!) { \
    repository(owner: $owner, name: $name) { \
        pullRequest(number: $number) { \
            reviews(first: 100) { \
                pageInfo { hasNextPage } \
                nodes { id databaseId state body submittedAt url author { login avatarUrl } } \
            } \
            reviewThreads(first: 100) { \
                pageInfo { hasNextPage } \
                nodes { \
                    id isResolved isOutdated resolvedBy { login } path line startLine originalLine diffSide \
                    comments(first: 50) { \
                        pageInfo { hasNextPage } \
                        nodes { \
                            id databaseId body createdAt updatedAt url diffHunk \
                            author { login avatarUrl } \
                            pullRequestReview { id databaseId } \
                        } \
                    } \
                } \
            } \
        } \
    } \
}";

async fn change_reviews_graphql(
    auth: &ResolvedAuth,
    owner: &str,
    name: &str,
    number: i64,
) -> Result<Option<ForgeReviewActivity>, ForgeError> {
    let url = graphql_url(&auth.api_base);
    let payload = serde_json::json!({
        "query": CHANGE_REVIEWS_QUERY,
        "variables": { "owner": owner, "name": name, "number": number },
    });
    let value: serde_json::Value = api_post(auth, &url, &payload)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad graphql reviews payload: {e}")))?;
    if value
        .get("errors")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|errs| !errs.is_empty())
    {
        return Ok(None);
    }
    let Some(pr_value) = value
        .pointer("/data/repository/pullRequest")
        .filter(|v| v.is_object())
    else {
        return Ok(None);
    };
    let pr: GqlPullReviews = serde_json::from_value(pr_value.clone())
        .map_err(|e| ForgeError::Network(format!("bad graphql reviews payload: {e}")))?;

    let mut partial = false;
    let mut reviews = Vec::new();
    if let Some(conn) = pr.reviews {
        if conn.page_info.is_some_and(|p| p.has_next_page) {
            partial = true;
        }
        for node in conn.nodes.into_iter().flatten() {
            let Some(verdict) = gh_review_verdict(&node.state) else {
                continue;
            };
            let Some(id) = gql_id_or_db_id(node.database_id, &node.id) else {
                continue;
            };
            let (author, author_avatar) = match node.author {
                Some(actor) => (
                    ForgeComment::author_name(Some(actor.login)),
                    actor.avatar_url.as_deref().and_then(sanitize_web_url),
                ),
                None => (None, None),
            };
            reviews.push(ForgeReview {
                id,
                author,
                author_avatar,
                verdict,
                body: truncate_chars(node.body.as_deref().unwrap_or_default(), BODY_CAP),
                submitted_at: node.submitted_at,
                html_url: node.url.as_deref().and_then(sanitize_web_url),
            });
        }
    }

    let mut threads = Vec::new();
    if let Some(conn) = pr.review_threads {
        if conn.page_info.is_some_and(|p| p.has_next_page) {
            partial = true;
        }
        for node in conn.nodes.into_iter().flatten() {
            if node.path.trim().is_empty() {
                continue;
            }
            let Some(comment_conn) = node.comments else {
                continue;
            };
            if comment_conn.page_info.is_some_and(|p| p.has_next_page) {
                partial = true;
            }
            let mut comments = Vec::new();
            for c in comment_conn.nodes.into_iter().flatten() {
                let Some(cid) = gql_id_or_db_id(c.database_id, &c.id) else {
                    continue;
                };
                let (author, author_avatar) = match c.author {
                    Some(actor) => (
                        ForgeComment::author_name(Some(actor.login)),
                        actor.avatar_url.as_deref().and_then(sanitize_web_url),
                    ),
                    None => (None, None),
                };
                let review_id = c
                    .pull_request_review
                    .and_then(|r| gql_id_or_db_id(r.database_id, &r.id));
                let diff_hunk = c
                    .diff_hunk
                    .as_deref()
                    .map(cap_diff_hunk)
                    .filter(|s| !s.is_empty());
                comments.push(ForgeReviewComment {
                    id: cid,
                    author,
                    author_avatar,
                    body: truncate_chars(c.body.as_deref().unwrap_or_default(), BODY_CAP),
                    updated_at: ForgeComment::edited_at(c.created_at.as_deref(), c.updated_at),
                    created_at: c.created_at,
                    html_url: c.url.as_deref().and_then(sanitize_web_url),
                    review_id,
                    diff_hunk,
                });
            }
            if comments.is_empty() {
                continue;
            }
            let diff_hunk = comments.iter().find_map(|c| c.diff_hunk.clone());
            let review_id = comments.iter().find_map(|c| c.review_id.clone());
            let resolved_by = node
                .resolved_by
                .and_then(|u| ForgeComment::author_name(Some(u.login)));
            let thread_id = if node.id.is_empty() {
                format!("thread-{}", comments[0].id)
            } else {
                node.id
            };
            threads.push(ForgeReviewThread {
                id: thread_id,
                path: node.path,
                line: node.line,
                start_line: node.start_line,
                original_line: node.original_line,
                side: gh_diff_side(node.diff_side.as_deref()),
                is_resolved: node.is_resolved,
                resolved_by,
                is_outdated: node.is_outdated,
                diff_hunk,
                review_id,
                comments,
            });
        }
    }

    Ok(Some(ForgeReviewActivity {
        reviews,
        threads,
        partial,
    }))
}

async fn change_reviews_rest(
    auth: &ResolvedAuth,
    repo: &str,
    number: i64,
) -> Result<ForgeReviewActivity, ForgeError> {
    let reviews_url = format!(
        "{}/repos/{repo}/pulls/{number}/reviews?per_page=100&page=1",
        auth.api_base
    );
    let reviews_resp = api_get(auth, &reviews_url).await?;
    let reviews_has_next = has_next_link(reviews_resp.headers());
    let raw_reviews: Vec<RawGhReview> = reviews_resp
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad reviews payload: {e}")))?;

    let comments_url = format!(
        "{}/repos/{repo}/pulls/{number}/comments?per_page=100&page=1",
        auth.api_base
    );
    let comments_resp = api_get(auth, &comments_url).await?;
    let comments_has_next = has_next_link(comments_resp.headers());
    let raw_comments: Vec<RawGhPullComment> = comments_resp
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad review comments payload: {e}")))?;

    let reviews = raw_reviews
        .into_iter()
        .filter_map(|r| {
            let verdict = gh_review_verdict(&r.state)?;
            let (author, author_avatar) = match r.user {
                Some(user) => (
                    ForgeComment::author_name(Some(user.login)),
                    user.avatar_url.as_deref().and_then(sanitize_web_url),
                ),
                None => (None, None),
            };
            Some(ForgeReview {
                id: r.id.to_string(),
                author,
                author_avatar,
                verdict,
                body: truncate_chars(r.body.as_deref().unwrap_or_default(), BODY_CAP),
                submitted_at: r.submitted_at,
                html_url: r.html_url.as_deref().and_then(sanitize_web_url),
            })
        })
        .collect();

    let mut threads: Vec<ForgeReviewThread> = Vec::new();
    let mut threads_by_root: HashMap<i64, usize> = HashMap::new();
    let mut comment_to_root: HashMap<i64, i64> = HashMap::new();

    for c in raw_comments {
        if c.path.trim().is_empty() {
            continue;
        }
        let (author, author_avatar) = match c.user {
            Some(user) => (
                ForgeComment::author_name(Some(user.login)),
                user.avatar_url.as_deref().and_then(sanitize_web_url),
            ),
            None => (None, None),
        };
        let review_id = c.pull_request_review_id.map(|id| id.to_string());
        let diff_hunk = c
            .diff_hunk
            .as_deref()
            .map(cap_diff_hunk)
            .filter(|s| !s.is_empty());
        let mapped = ForgeReviewComment {
            id: c.id.to_string(),
            author,
            author_avatar,
            body: truncate_chars(c.body.as_deref().unwrap_or_default(), BODY_CAP),
            updated_at: ForgeComment::edited_at(c.created_at.as_deref(), c.updated_at),
            created_at: c.created_at,
            html_url: c.html_url.as_deref().and_then(sanitize_web_url),
            review_id: review_id.clone(),
            diff_hunk: diff_hunk.clone(),
        };
        let existing_root = c.in_reply_to_id.and_then(|parent| {
            comment_to_root
                .get(&parent)
                .copied()
                .or_else(|| threads_by_root.contains_key(&parent).then_some(parent))
        });
        let anchor = existing_root.unwrap_or_else(|| c.in_reply_to_id.unwrap_or(c.id));
        if existing_root.is_some() {
            if let Some(idx) = threads_by_root.get(&anchor).copied() {
                threads[idx].comments.push(mapped);
                comment_to_root.insert(c.id, anchor);
                continue;
            }
        }
        let idx = threads.len();
        threads_by_root.insert(anchor, idx);
        comment_to_root.insert(c.id, anchor);
        threads.push(ForgeReviewThread {
            id: format!("rest-thread-{}", c.id),
            path: c.path,
            line: c.line,
            start_line: c.start_line,
            original_line: c.original_line,
            side: gh_diff_side(c.side.as_deref()),
            is_resolved: false,
            resolved_by: None,
            is_outdated: c.line.is_none(),
            diff_hunk,
            review_id,
            comments: vec![mapped],
        });
    }

    let _ = (reviews_has_next, comments_has_next);
    Ok(ForgeReviewActivity {
        reviews,
        threads,
        // REST `/pulls/{n}/comments` does not expose thread resolution state.
        partial: true,
    })
}

/// Pull request reviews (verdicts + summaries) and line-anchored review threads.
///
/// Uses a single GitHub GraphQL request so `isResolved`, `resolvedBy`, and
/// `isOutdated` come back with the threads; falls back to REST (`/reviews` and
/// `/pulls/{n}/comments` grouped by `in_reply_to_id`) only when GraphQL is
/// unsupported/absent on the endpoint, rather than masking auth or rate-limit
/// errors.
pub async fn change_reviews(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
) -> Result<ForgeReviewActivity, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let Some((owner, name)) = repo.split_once('/') else {
        return Err(ForgeError::Invalid(format!("bad repository path: {owner_repo}")));
    };
    match change_reviews_graphql(auth, owner, name, number).await {
        Ok(Some(activity)) => Ok(activity),
        Ok(None)
        | Err(
            ForgeError::NotFound
            | ForgeError::Api {
                status: 404 | 405 | 501,
                ..
            },
        ) => change_reviews_rest(auth, &repo, number).await,
        Err(err) => Err(err),
    }
}

/// One page of an item's conversation.
///
/// `/repos/{o}/{r}/issues/{n}/comments` serves ISSUES AND PULL REQUESTS alike
/// — a pull request is an issue here — which is why this takes no item kind at
/// all, and why it is also the endpoint the write-back posts to
/// (`deliver::create_issue_comment`). `/pulls/{n}/comments` is a different
/// collection: review comments anchored to a diff line, which are not what the
/// item's `comments` count counts and not what a reader of the thread expects
/// to find in it.
///
/// On the CORE quota (5000/hour), not search's 30-per-minute one — which is
/// what makes opening the detail panel cheap even though the list it sits over
/// is paid for out of the smaller budget.
pub async fn list_comments(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    page: u32,
    per_page: u32,
) -> Result<ForgeCommentList, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    // Oldest first, which is this endpoint's own default and the only order a
    // conversation reads in. It takes no `sort` parameter, so there is nothing
    // to state — the ascending order is why "load more" appends.
    let url = format!(
        "{}/repos/{repo}/issues/{number}/comments?page={page}&per_page={per_page}",
        auth.api_base
    );
    let response = api_get(auth, &url).await?;
    // The pagination header, never the row count: a full page is not proof of
    // a next one, and GitHub says so explicitly.
    let has_next = has_next_link(response.headers());
    let raw: Vec<RawComment> = response
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad comments payload: {e}")))?;
    Ok(ForgeCommentList {
        comments: raw.into_iter().map(RawComment::into_comment).collect(),
        page,
        per_page,
        has_next,
    })
}

#[derive(Debug, Deserialize)]
struct RawComment {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    user: Option<RawCommentUser>,
}

#[derive(Debug, Deserialize)]
struct RawCommentUser {
    #[serde(default)]
    login: String,
    #[serde(default)]
    avatar_url: Option<String>,
}

impl RawComment {
    fn into_comment(self) -> ForgeComment {
        let (author, author_avatar) = match self.user {
            Some(user) => (
                ForgeComment::author_name(Some(user.login)),
                user.avatar_url.as_deref().and_then(sanitize_web_url),
            ),
            None => (None, None),
        };
        ForgeComment {
            id: self.id.to_string(),
            author,
            author_avatar,
            body: truncate_chars(self.body.as_deref().unwrap_or_default(), BODY_CAP),
            updated_at: ForgeComment::edited_at(self.created_at.as_deref(), self.updated_at),
            created_at: self.created_at,
            html_url: self.html_url.as_deref().and_then(sanitize_web_url),
        }
    }
}

// ── writes ──────────────────────────────────────────────────────────────────

/// `POST /repos/{o}/{r}/issues/{n}/comments` — the SAME collection
/// [`list_comments`] reads, which is what makes an optimistic append honest: a
/// comment posted here is one the next page of the thread will contain.
///
/// A pull request is an issue at GitHub, so this takes no kind. Note it is not
/// `/pulls/{n}/comments`, which is the review-comment collection anchored to a
/// diff line and is neither what the item's `comments` count counts nor what a
/// reader of the thread expects to find in it.
pub async fn create_comment(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    body: &str,
) -> Result<ForgeComment, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let url = format!("{}/repos/{repo}/issues/{number}/comments", auth.api_base);
    let raw: RawComment = api_post(auth, &url, &serde_json::json!({ "body": body }))
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad comment payload: {e}")))?;
    Ok(raw.into_comment())
}

/// Close or reopen one item, and hand back the row as the forge now sees it.
///
/// Two endpoints, picked by kind. `/issues/{n}` would very likely serve both —
/// a pull request is an issue here — but `/pulls/{n}` is the documented way to
/// change a pull request's state and its response carries `merged_at` at the
/// top level, which is the one field that tells a merged change from a closed
/// one. Guessing wrong on a merged pull request would paint it "closed".
///
/// The returned row is what the panel and the list both adopt, rather than a
/// local flip of `state`: reopening an issue somebody else closed can fail, be
/// silently refused by a lock, or land alongside edits made in the browser —
/// and the row the forge answers with is the only one of those that is true.
pub async fn set_item_state(
    auth: &ResolvedAuth,
    owner_repo: &str,
    kind: ForgeItemKind,
    number: i64,
    action: ForgeStateAction,
) -> Result<ForgeIssueRow, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let collection = match kind {
        ForgeItemKind::Issue => "issues",
        ForgeItemKind::Change => "pulls",
    };
    let url = format!("{}/repos/{repo}/{collection}/{number}", auth.api_base);
    let raw: RawIssue = api_patch(
        auth,
        &url,
        &serde_json::json!({ "state": action.github_state() }),
    )
    .await?
    .json()
    .await
    .map_err(|e| ForgeError::Network(format!("bad item payload: {e}")))?;
    Ok(raw.into_row(kind == ForgeItemKind::Change))
}

/// `GET /repos/{o}/{r}/issues/{n}` or `/pulls/{n}` — one item's state, and
/// the commit a merged pull request landed as: what an action taken on it is
/// checked against afterwards.
pub async fn item_facts(
    auth: &ResolvedAuth,
    owner_repo: &str,
    kind: ForgeItemKind,
    number: i64,
) -> Result<super::ItemFacts, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!(
            "bad work item number: {number}"
        )));
    }
    let collection = match kind {
        ForgeItemKind::Issue => "issues",
        ForgeItemKind::Change => "pulls",
    };
    let url = format!("{}/repos/{repo}/{collection}/{number}", auth.api_base);
    let raw: serde_json::Value = api_get(auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad item payload: {e}")))?;
    Ok(super::ItemFacts::from_json(&raw))
}

/// `POST /repos/{o}/{r}/issues` — open an issue, and hand back the row for it.
///
/// The row is what lets the list show the new issue without a refetch, and it
/// is the forge's copy rather than the draft echoed back: labels the repository
/// does not have are dropped by GitHub, not applied, and the number and URL
/// only exist once it has been written.
pub async fn create_issue(
    auth: &ResolvedAuth,
    owner_repo: &str,
    draft: &ResolvedNewIssue,
) -> Result<ForgeIssueRow, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    let url = format!("{}/repos/{repo}/issues", auth.api_base);
    let mut payload = serde_json::json!({ "title": draft.title });
    if let Some(body) = draft.body.as_deref() {
        payload["body"] = serde_json::Value::String(body.to_string());
    }
    if !draft.labels.is_empty() {
        payload["labels"] = serde_json::Value::from(draft.labels.clone());
    }
    let raw: RawIssue = api_post(auth, &url, &payload)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad issue payload: {e}")))?;
    Ok(raw.into_row(false))
}

// ── proposed changes ────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct RawPull {
    #[serde(default)]
    number: i64,
    #[serde(default)]
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    merged: bool,
    /// Tri-state on purpose — see [`ForgeChangeDetail::mergeable`].
    #[serde(default)]
    mergeable: Option<bool>,
    #[serde(default)]
    mergeable_state: Option<String>,
    #[serde(default)]
    additions: Option<i64>,
    #[serde(default)]
    deletions: Option<i64>,
    #[serde(default)]
    changed_files: Option<i64>,
    #[serde(default)]
    commits: Option<i64>,
    #[serde(default)]
    head: Option<RawPullRef>,
    #[serde(default)]
    base: Option<RawPullRef>,
    #[serde(default)]
    updated_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawPullRef {
    #[serde(default, rename = "ref")]
    ref_name: String,
    #[serde(default)]
    sha: Option<String>,
    #[serde(default)]
    repo: Option<RawPullRepo>,
}

#[derive(Debug, Deserialize)]
struct RawPullRepo {
    #[serde(default)]
    full_name: Option<String>,
}

/// One pull request's branches, size and CI — everything the panel shows that
/// a list row does not carry.
///
/// Three requests, all on the CORE quota (5000/hour) rather than search's
/// thirty-a-minute one: the pull itself, then its head commit's check runs and
/// its legacy commit statuses. Both check collections are asked for because
/// repositories genuinely use one or the other — GitHub Actions writes check
/// runs, while external CI (and anything still on the older integration API)
/// writes commit statuses, and a panel that read only one would show "no
/// checks" over a red build.
pub async fn change_detail(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
) -> Result<ForgeChangeDetail, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let url = format!("{}/repos/{repo}/pulls/{number}", auth.api_base);
    let raw: RawPull = api_get(auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad pull payload: {e}")))?;

    let head_sha = raw.head.as_ref().and_then(|h| h.sha.clone());
    let checks = match head_sha.as_deref() {
        Some(sha) => head_checks(auth, &repo, sha).await,
        // No head commit to ask about (a pull whose branch was deleted after a
        // merge can answer this way): nothing was asked, so nothing is claimed.
        None => ForgeCheckList::unavailable(),
    };

    // The head repository is shown only when it is somebody ELSE's — a fork is
    // the fact worth a line; "acme/app → acme/app" is noise on every other
    // change. `same_repo` rather than `==`: GitHub answers in canonical casing.
    let head_repo = raw
        .head
        .as_ref()
        .and_then(|h| h.repo.as_ref())
        .and_then(|r| r.full_name.clone())
        .filter(|full| !super::same_repo(full, &repo));

    // Only an OPEN change from a FORK can have runs held for approval — GitHub
    // never holds a same-repository push — so nothing is asked otherwise. A
    // failure to read them costs this section and nothing else.
    let workflow_approval = if head_repo.is_some() && raw.state == "open" && !raw.merged {
        match pending_runs_for_pull(auth, &repo, number, &raw).await {
            Ok(found) if !found.runs.is_empty() || found.incomplete => {
                let can_approve = if found.runs.is_empty() {
                    None
                } else {
                    can_push(auth, &repo).await
                };
                Some(ForgeWorkflowApproval {
                    runs: found
                        .runs
                        .into_iter()
                        .map(|run| ForgePendingRun {
                            id: run.id.to_string(),
                            name: run.display_name(),
                            url: run.html_url.as_deref().and_then(sanitize_web_url),
                        })
                        .collect(),
                    incomplete: found.incomplete,
                    ambiguous: found.ambiguous,
                    can_approve,
                })
            }
            _ => None,
        }
    } else {
        None
    };

    // Blocked by the forge: whether by a review is worth one more read
    // (6.6) — only then. One that cannot be read says nothing.
    let review = if raw.state == "open"
        && !raw.merged
        && raw.mergeable_state.as_deref() == Some("blocked")
    {
        super::feedback::github_review_gate(auth, &repo, number).await
    } else {
        None
    };

    Ok(ForgeChangeDetail {
        number: if raw.number > 0 { raw.number } else { number },
        base_ref: raw.base.as_ref().map(|b| b.ref_name.clone()).unwrap_or_default(),
        head_ref: raw.head.as_ref().map(|h| h.ref_name.clone()).unwrap_or_default(),
        head_repo,
        head_sha,
        draft: raw.draft,
        // Same normalization the row gets: GitHub has no `merged` state, so a
        // merged pull reports `closed` and only `merged` tells them apart.
        state: if raw.merged {
            "merged".to_string()
        } else {
            raw.state
        },
        mergeable: raw.mergeable,
        merge_state: raw.mergeable_state.filter(|s| !s.is_empty()),
        additions: raw.additions,
        deletions: raw.deletions,
        changed_files: raw.changed_files,
        commits: raw.commits,
        checks,
        updated_at: raw.updated_at.filter(|s| !s.is_empty()),
        workflow_approval,
        review,
    })
}

#[derive(Debug, Deserialize)]
struct RawCheckRunPage {
    #[serde(default)]
    check_runs: Vec<RawCheckRun>,
    /// How many there are in all: more than this page holds means the list
    /// is not the whole answer.
    #[serde(default)]
    total_count: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct RawCheckRun {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    name: String,
    /// queued | in_progress | completed | waiting | requested | pending
    #[serde(default)]
    status: String,
    /// Only once `status` is `completed`.
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    output: Option<RawCheckOutput>,
    #[serde(default)]
    app: Option<RawCheckApp>,
    #[serde(default)]
    check_suite: Option<RawCheckSuiteRef>,
}

#[derive(Debug, Deserialize)]
struct RawCheckApp {
    #[serde(default)]
    slug: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawCheckSuiteRef {
    #[serde(default)]
    id: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct RawActionsRunPage {
    #[serde(default)]
    workflow_runs: Vec<RawActionsRun>,
}

#[derive(Debug, Deserialize)]
struct RawActionsRun {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    workflow_id: Option<i64>,
    #[serde(default)]
    check_suite_id: Option<i64>,
    #[serde(default)]
    event: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    head_branch: Option<String>,
    #[serde(default)]
    head_repository: Option<RawPullRepo>,
    #[serde(default)]
    pull_requests: Vec<RawRunPull>,
}

#[derive(Debug, Deserialize)]
struct RawCheckOutput {
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawCombinedStatus {
    #[serde(default)]
    statuses: Vec<RawCommitStatus>,
    #[serde(default)]
    total_count: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct RawCommitStatus {
    #[serde(default)]
    id: i64,
    /// The status' name — `context`, not `name`.
    #[serde(default)]
    context: String,
    /// success | failure | error | pending
    #[serde(default)]
    state: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
}

/// Max pages of `/actions/runs?head_sha=...` consulted when resolving
/// duplicate GitHub Actions check suites on the same commit.
const ACTIONS_SUITE_LOOKUP_PAGES: u32 = 3;

#[derive(Debug, PartialEq, Eq, Hash)]
struct ActionsWorkflowGroup {
    workflow_id: i64,
    event: String,
    head_repo: Option<String>,
    head_branch: Option<String>,
    pull_numbers: Vec<i64>,
}

struct SuiteRunMeta {
    group: ActionsWorkflowGroup,
    run_id: i64,
    skipped: bool,
}

fn is_github_actions_run(run: &RawCheckRun) -> bool {
    run.app.as_ref().and_then(|app| app.slug.as_deref()) == Some("github-actions")
}

fn github_actions_suite_ids(runs: &[RawCheckRun]) -> HashSet<i64> {
    runs.iter()
        .filter(|run| is_github_actions_run(run))
        .filter_map(|run| run.check_suite.as_ref().and_then(|s| s.id))
        .filter(|&id| id > 0)
        .collect()
}

/// Identify GitHub Actions check suites superseded by another run of the SAME
/// workflow (`workflow_id`, `event`, `head_repository`, `head_branch`,
/// `pull_requests`) already present on this commit — e.g. a Draft
/// `opened`/`synchronize` skipped run superseded by a `ready_for_review` run.
///
/// Independent workflows that share a job name (such as `Rust checks (Linux)`
/// in both `fork-test.yml` and `fork-release.yml`), distinct events, distinct
/// branches/forks, distinct PRs sharing one head branch, `pull_request*` runs
/// without PR numbers (e.g. fork PRs where GitHub omits `pull_requests`),
/// input-bearing or external-state events (only `pull_request`,
/// `pull_request_target`, and `push` are eligible), suites unseen in
/// `present_suite_ids`, and conflicting suite metadata are never collapsed. A
/// newer all-skipped run never hides an older non-skipped run.
fn find_superseded_actions_suites(
    workflow_runs: &[RawActionsRun],
    present_suite_ids: &HashSet<i64>,
) -> HashSet<i64> {
    let mut by_suite: HashMap<i64, Option<SuiteRunMeta>> = HashMap::new();
    for run in workflow_runs {
        let Some(suite_id) = run.check_suite_id.filter(|&id| id > 0) else {
            continue;
        };
        if !present_suite_ids.contains(&suite_id) {
            continue;
        }
        let Some(workflow_id) = run.workflow_id.filter(|&id| id > 0) else {
            continue;
        };
        // Only deterministic, input-free events can be treated as repeated
        // attempts of the same check. `workflow_dispatch` / `workflow_call` /
        // `repository_dispatch` / `schedule` runs may execute with different
        // inputs or external state and must fail closed.
        if !matches!(
            run.event.as_str(),
            "pull_request" | "pull_request_target" | "push"
        ) || run.id <= 0
        {
            continue;
        }
        let mut pull_numbers: Vec<i64> = run
            .pull_requests
            .iter()
            .map(|pr| pr.number)
            .filter(|&n| n > 0)
            .collect();
        pull_numbers.sort_unstable();
        pull_numbers.dedup();
        // `pull_request*` runs execute against PR-specific merge refs; when
        // GitHub omits `pull_requests` (e.g. fork PRs), fail closed instead of
        // risking collapsing two PRs that share the same head branch.
        if run.event.starts_with("pull_request") && pull_numbers.is_empty() {
            continue;
        }
        let group = ActionsWorkflowGroup {
            workflow_id,
            event: run.event.clone(),
            head_repo: run
                .head_repository
                .as_ref()
                .and_then(|r| r.full_name.as_deref())
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase),
            head_branch: run
                .head_branch
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            pull_numbers,
        };
        let skipped = run.status.as_deref() == Some("completed")
            && run.conclusion.as_deref() == Some("skipped");
        by_suite
            .entry(suite_id)
            .and_modify(|slot| {
                if let Some(existing) = slot.as_mut() {
                    if existing.group != group {
                        *slot = None;
                    } else if run.id > existing.run_id {
                        existing.run_id = run.id;
                        existing.skipped = skipped;
                    }
                }
            })
            .or_insert_with(|| {
                Some(SuiteRunMeta {
                    group,
                    run_id: run.id,
                    skipped,
                })
            });
    }

    let mut grouped: HashMap<ActionsWorkflowGroup, Vec<(i64, i64, bool)>> = HashMap::new();
    for (suite_id, entry) in by_suite {
        if let Some(meta) = entry {
            grouped
                .entry(meta.group)
                .or_default()
                .push((suite_id, meta.run_id, meta.skipped));
        }
    }

    let mut superseded = HashSet::new();
    for suites in grouped.into_values() {
        if suites.len() < 2 {
            continue;
        }
        let Some(&(winner_suite_id, _, _)) = suites
            .iter()
            .max_by_key(|&&(suite_id, run_id, skipped)| (!skipped, run_id, suite_id))
        else {
            continue;
        };
        for (suite_id, _, _) in suites {
            if suite_id != winner_suite_id {
                superseded.insert(suite_id);
            }
        }
    }
    superseded
}

async fn fetch_superseded_actions_suites(
    auth: &ResolvedAuth,
    repo: &str,
    sha: &str,
    present_suite_ids: &HashSet<i64>,
) -> HashSet<i64> {
    if present_suite_ids.len() < 2 {
        return HashSet::new();
    }
    let mut workflow_runs = Vec::new();
    let mut resolved_suites = HashSet::new();
    for page in 1..=ACTIONS_SUITE_LOOKUP_PAGES {
        let url = format!(
            "{}/repos/{repo}/actions/runs?head_sha={sha}&per_page={LABEL_PAGE_SIZE}&page={page}",
            auth.api_base
        );
        let Ok(response) = api_get(auth, &url).await else {
            break;
        };
        let more = has_next_link(response.headers());
        let Ok(batch) = response.json::<RawActionsRunPage>().await else {
            break;
        };
        for run in &batch.workflow_runs {
            if let Some(suite_id) = run
                .check_suite_id
                .filter(|id| present_suite_ids.contains(id))
            {
                resolved_suites.insert(suite_id);
            }
        }
        workflow_runs.extend(batch.workflow_runs);
        if !more || resolved_suites.len() == present_suite_ids.len() {
            break;
        }
    }
    find_superseded_actions_suites(&workflow_runs, present_suite_ids)
}

/// The head commit's checks, from BOTH of GitHub's collections.
///
/// Failure is not propagated: a token without `checks:read` still lists the
/// pull request perfectly well, and losing the panel over a section of it would
/// be a worse answer than the section saying it could not look. Which is
/// exactly what [`ForgeCheckList::unavailable`] means — and why it is not the
/// same value as "there are no checks".
///
/// The two collections sit behind two SEPARATE fine-grained permissions
/// ("Checks" and "Commit statuses"), so half an answer is a real outcome: a
/// token granted only the latter is refused by `/check-runs` and handed an
/// empty `200 []` by `/status`. Reporting that as a complete empty list is the
/// original bug in disguise — GitHub Actions is red and the panel says nothing
/// ran — so a half answer comes back as [`ForgeCheckList::partial`].
async fn head_checks(auth: &ResolvedAuth, repo: &str, sha: &str) -> ForgeCheckList {
    // The sha comes from GitHub's own response, but it lands in a URL path, so
    // it is checked like anything else that does.
    if sha.is_empty() || !sha.chars().all(|c| c.is_ascii_alphanumeric()) {
        return ForgeCheckList::unavailable();
    }
    // A collection with more than one page holds is read as not whole: a
    // failing check on the next page must not read as green.
    let mut more = false;
    let runs: Option<Vec<ForgeCheck>> = async {
        let url = format!(
            "{}/repos/{repo}/commits/{sha}/check-runs?per_page={LABEL_PAGE_SIZE}",
            auth.api_base
        );
        let page: RawCheckRunPage = api_get(auth, &url).await.ok()?.json().await.ok()?;
        if page.total_count.is_some_and(|n| n > page.check_runs.len()) {
            more = true;
        }
        let actions_suites = github_actions_suite_ids(&page.check_runs);
        let superseded_suites = if actions_suites.len() >= 2 {
            fetch_superseded_actions_suites(auth, repo, sha, &actions_suites).await
        } else {
            HashSet::new()
        };
        Some(
            page.check_runs
                .into_iter()
                .filter(|run| {
                    !(is_github_actions_run(run)
                        && run
                            .check_suite
                            .as_ref()
                            .and_then(|suite| suite.id)
                            .is_some_and(|id| superseded_suites.contains(&id)))
                })
                .map(|run| ForgeCheck {
                    id: format!("run-{}", run.id),
                    state: check_run_state(&run.status, run.conclusion.as_deref()),
                    summary: run
                        .output
                        .and_then(|o| o.title)
                        .filter(|title| !title.trim().is_empty()),
                    url: run.html_url.as_deref().and_then(sanitize_web_url),
                    name: run.name,
                    // GitHub has no per-check "allowed to fail" flag; that is a
                    // branch-protection property of the repository, not of the run.
                    allow_failure: false,
                })
                .collect(),
        )
    }
    .await;

    let statuses: Option<Vec<ForgeCheck>> = async {
        let url = format!(
            "{}/repos/{repo}/commits/{sha}/status?per_page={LABEL_PAGE_SIZE}",
            auth.api_base
        );
        let combined: RawCombinedStatus = api_get(auth, &url).await.ok()?.json().await.ok()?;
        if combined
            .total_count
            .is_some_and(|n| n > combined.statuses.len())
        {
            more = true;
        }
        Some(
            combined
                .statuses
                .into_iter()
                .map(|status| ForgeCheck {
                    id: format!("status-{}", status.id),
                    state: commit_status_state(&status.state),
                    summary: status
                        .description
                        .filter(|description| !description.trim().is_empty()),
                    url: status.target_url.as_deref().and_then(sanitize_web_url),
                    name: status.context,
                    allow_failure: false,
                })
                .collect(),
        )
    }
    .await;

    if runs.is_none() && statuses.is_none() {
        return ForgeCheckList::unavailable();
    }
    let partial = runs.is_none() || statuses.is_none() || more;
    let mut checks = runs.unwrap_or_default();
    // A repository can have both, and an integration that writes each way
    // writes the same NAME to both — showing it twice reads as two checks that
    // could disagree.
    for status in statuses.unwrap_or_default() {
        if !checks.iter().any(|check| check.name == status.name) {
            checks.push(status);
        }
    }
    if partial {
        ForgeCheckList::partial(checks)
    } else {
        ForgeCheckList::available(checks)
    }
}

/// A check run's `status` × `conclusion`, folded into the one vocabulary.
fn check_run_state(status: &str, conclusion: Option<&str>) -> ForgeCheckState {
    // `conclusion` is only meaningful once the run has completed; a queued run
    // carries `null` there and reading it as "no verdict" would grey out every
    // check that has not started.
    if status != "completed" {
        return match status {
            "in_progress" => ForgeCheckState::Running,
            _ => ForgeCheckState::Queued,
        };
    }
    match conclusion.unwrap_or_default() {
        "success" => ForgeCheckState::Success,
        // `action_required` is a failure that names its own remedy: the change
        // does not go in until somebody does something.
        "failure" | "timed_out" | "startup_failure" | "action_required" => ForgeCheckState::Failure,
        // Neutral, skipped, cancelled, stale — ran (or deliberately did not)
        // and produced no verdict. NOT success: a skipped required check is
        // not a pass.
        _ => ForgeCheckState::Neutral,
    }
}

/// The legacy commit-status vocabulary. `error` and `failure` are different
/// words for the same outcome as far as a strip of indicators is concerned.
fn commit_status_state(state: &str) -> ForgeCheckState {
    match state {
        "success" => ForgeCheckState::Success,
        "failure" | "error" => ForgeCheckState::Failure,
        "pending" => ForgeCheckState::Running,
        _ => ForgeCheckState::Neutral,
    }
}

// ── CI for the list, and runs held for approval ─────────────────────────────

/// The GraphQL endpoint beside a REST base. github.com serves REST at
/// `api.github.com` and GraphQL at `api.github.com/graphql`; an Enterprise
/// Server serves REST under `/api/v3` and GraphQL at `/api/graphql`.
pub fn graphql_url(api_base: &str) -> String {
    let base = api_base.trim_end_matches('/');
    match base.strip_suffix("/api/v3") {
        Some(root) => format!("{root}/api/graphql"),
        None => format!("{base}/graphql"),
    }
}

/// API bases whose GraphQL schema has no per-state check counts (Enterprise
/// Servers older than the field). Learned from the schema error the first query
/// gets, so every later page asks the reduced query straight away.
static NO_CHECK_COUNTS: LazyLock<RwLock<std::collections::HashSet<String>>> =
    LazyLock::new(|| RwLock::new(std::collections::HashSet::new()));

/// Suites read per change when looking for held workflows. Best-effort on the
/// LIST — a commit rarely carries more than a handful of suites, and the detail
/// panel's REST read is the authoritative one, paginated (see
/// [`pending_runs_for_pull`]). A truncated read only ever MISSES a mark; it can
/// never claim one.
const SUMMARY_SUITES: u32 = 50;

/// The GraphQL query for one page of changes: one alias per change, so a page
/// costs ONE request whatever its size. Numbers are validated positive integers
/// (see [`super::CheckSummariesQuery::resolve`]) and are the only thing written
/// into the query text; the repository travels as variables.
fn summaries_query(numbers: &[i64], with_counts: bool) -> String {
    let rollup = if with_counts {
        "state contexts(first: 0) { totalCount checkRunCountsByState { state count } \
         statusContextCountsByState { state count } }"
    } else {
        "state"
    };
    let mut query =
        String::from("query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {");
    for n in numbers {
        query.push_str(&format!(
            " p{n}: pullRequest(number: {n}) {{ commits(last: 1) {{ nodes {{ commit {{ \
             statusCheckRollup {{ {rollup} }} \
             checkSuites(first: {SUMMARY_SUITES}) {{ nodes {{ conclusion app {{ slug }} \
             workflowRun {{ databaseId }} }} }} }} }} }} }}"
        ));
    }
    query.push_str(" } }");
    query
}

/// A check-run state as GraphQL counts it, folded the way
/// [`check_run_state`] folds the REST pair — so a row and the panel agree.
fn count_check_run(counts: &mut ForgeCheckCounts, state: &str, n: u32) {
    match state {
        "SUCCESS" => counts.passing += n,
        "FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED" => counts.failing += n,
        "QUEUED" | "IN_PROGRESS" | "PENDING" | "WAITING" | "REQUESTED" => counts.pending += n,
        "NEUTRAL" | "SKIPPED" | "CANCELLED" | "STALE" | "COMPLETED" => counts.neutral += n,
        _ => {}
    }
}

/// A commit-status state as GraphQL counts it — [`commit_status_state`]'s fold.
fn count_status_context(counts: &mut ForgeCheckCounts, state: &str, n: u32) {
    match state {
        "SUCCESS" => counts.passing += n,
        "FAILURE" | "ERROR" => counts.failing += n,
        "PENDING" | "EXPECTED" => counts.pending += n,
        _ => {}
    }
}

/// GitHub's own rollup word, for when no counts are to be had.
fn rollup_verdict(state: &str) -> ForgeCheckVerdict {
    match state {
        "SUCCESS" => ForgeCheckVerdict::Success,
        "FAILURE" | "ERROR" => ForgeCheckVerdict::Failure,
        "PENDING" | "EXPECTED" => ForgeCheckVerdict::Running,
        _ => ForgeCheckVerdict::Neutral,
    }
}

fn count_value(node: &serde_json::Value) -> u32 {
    node.get("count")
        .and_then(serde_json::Value::as_u64)
        .map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX))
}

/// One change's summary out of its alias, or `None` when it cannot be read.
fn summary_from_node(
    number: i64,
    node: &serde_json::Value,
    with_counts: bool,
) -> Option<ForgeCheckSummary> {
    let commit = node
        .pointer("/commits/nodes/0/commit")
        .filter(|c| c.is_object())?;
    let rollup = commit.get("statusCheckRollup").filter(|r| r.is_object());

    let counts = match rollup {
        Some(rollup) if with_counts => {
            let contexts = rollup.get("contexts")?;
            let mut counts = ForgeCheckCounts {
                total: contexts
                    .get("totalCount")
                    .and_then(serde_json::Value::as_u64)
                    .map_or(0, |n| u32::try_from(n).unwrap_or(u32::MAX)),
                ..ForgeCheckCounts::default()
            };
            for entry in contexts
                .get("checkRunCountsByState")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
            {
                let state = entry.get("state").and_then(serde_json::Value::as_str);
                count_check_run(&mut counts, state.unwrap_or_default(), count_value(entry));
            }
            for entry in contexts
                .get("statusContextCountsByState")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
            {
                let state = entry.get("state").and_then(serde_json::Value::as_str);
                count_status_context(&mut counts, state.unwrap_or_default(), count_value(entry));
            }
            Some(counts)
        }
        _ => None,
    };
    let verdict = match (&counts, rollup) {
        (Some(counts), _) => counts.verdict(),
        (None, Some(rollup)) => rollup
            .get("state")
            .and_then(serde_json::Value::as_str)
            .map(rollup_verdict),
        (None, None) => None,
    };

    // Held workflows. Only GitHub Actions' own suites, and only ones that name
    // a run: another App's suite can sit "action required" for reasons of its
    // own that no approval here would clear.
    let awaiting_approval = commit
        .pointer("/checkSuites/nodes")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|suite| {
            suite.get("conclusion").and_then(serde_json::Value::as_str) == Some("ACTION_REQUIRED")
                && suite.pointer("/app/slug").and_then(serde_json::Value::as_str)
                    == Some("github-actions")
                && suite
                    .pointer("/workflowRun/databaseId")
                    .is_some_and(|id| !id.is_null())
        })
        .count();

    Some(ForgeCheckSummary {
        number,
        verdict,
        counts,
        awaiting_approval: u32::try_from(awaiting_approval).unwrap_or(u32::MAX),
    })
}

/// Whether a GraphQL answer is the schema refusing the counts fields — the
/// one error that a narrower query fixes.
fn lacks_count_fields(errors: &[serde_json::Value]) -> bool {
    errors.iter().any(|e| {
        let message = e.get("message").and_then(serde_json::Value::as_str).unwrap_or_default();
        let undefined = e.pointer("/extensions/code").and_then(serde_json::Value::as_str)
            == Some("undefinedField");
        (undefined || message.contains("doesn't exist on type"))
            && (message.contains("CountsByState") || message.contains("totalCount"))
    })
}

/// CI summaries for one page of pull requests, in ONE GraphQL request.
///
/// Decoration for the list, so it never fails: anything the forge will not
/// answer is unknown (see [`ForgeCheckSummaryList`]) — a change whose alias
/// came back null or with an error of its own (a fine-grained token without
/// "Checks: read" gets exactly that) is left out, rather than reported as
/// having no checks.
pub async fn check_summaries(
    auth: &ResolvedAuth,
    owner_repo: &str,
    numbers: &[i64],
) -> ForgeCheckSummaryList {
    let Some(repo) = super::normalize_repo(owner_repo) else {
        return ForgeCheckSummaryList::unavailable();
    };
    if numbers.is_empty() {
        return ForgeCheckSummaryList {
            available: true,
            items: Vec::new(),
        };
    }
    let Some((owner, name)) = repo.split_once('/') else {
        return ForgeCheckSummaryList::unavailable();
    };
    let url = graphql_url(&auth.api_base);
    let mut with_counts = !NO_CHECK_COUNTS
        .read()
        .is_ok_and(|set| set.contains(&auth.api_base));

    // At most two passes: the second only after the schema said it has no
    // counts, and never again for this server.
    for _ in 0..2 {
        let body = serde_json::json!({
            "query": summaries_query(numbers, with_counts),
            "variables": { "owner": owner, "name": name },
        });
        let Ok(response) = api_post(auth, &url, &body).await else {
            return ForgeCheckSummaryList::unavailable();
        };
        let Ok(value) = response.json::<serde_json::Value>().await else {
            return ForgeCheckSummaryList::unavailable();
        };
        let errors = value
            .get("errors")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default();
        if with_counts && lacks_count_fields(&errors) {
            if let Ok(mut set) = NO_CHECK_COUNTS.write() {
                set.insert(auth.api_base.clone());
            }
            with_counts = false;
            continue;
        }
        let Some(repository) = value
            .pointer("/data/repository")
            .filter(|r| r.is_object())
        else {
            return ForgeCheckSummaryList::unavailable();
        };
        // Aliases an error is about. An error with no path, or one about the
        // repository as a whole, leaves nothing trustworthy.
        let mut errored = std::collections::HashSet::new();
        for error in &errors {
            // `["repository", "p12", …]` is about one change. A schema error's
            // path starts at `"query"` instead, and has no data behind it.
            let path = error.get("path").and_then(serde_json::Value::as_array);
            let under_repository = path
                .and_then(|p| p.first())
                .and_then(serde_json::Value::as_str)
                == Some("repository");
            match path
                .filter(|_| under_repository)
                .and_then(|path| path.get(1))
                .and_then(serde_json::Value::as_str)
            {
                Some(alias) => {
                    errored.insert(alias.to_string());
                }
                None => return ForgeCheckSummaryList::unavailable(),
            }
        }
        let items = numbers
            .iter()
            .filter_map(|n| {
                let alias = format!("p{n}");
                if errored.contains(&alias) {
                    return None;
                }
                let node = repository.get(&alias).filter(|v| v.is_object())?;
                summary_from_node(*n, node, with_counts)
            })
            .collect();
        return ForgeCheckSummaryList {
            available: true,
            items,
        };
    }
    ForgeCheckSummaryList::unavailable()
}

#[derive(Debug, Deserialize)]
struct RawRunPage {
    #[serde(default)]
    workflow_runs: Vec<RawRun>,
}

#[derive(Debug, Deserialize)]
struct RawRun {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    display_title: Option<String>,
    #[serde(default)]
    event: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    head_sha: String,
    #[serde(default)]
    head_branch: Option<String>,
    #[serde(default)]
    head_repository: Option<RawPullRepo>,
    /// The pull requests GitHub ties the run to. ALWAYS empty for a run from a
    /// fork — which is every run that can be held — so it can confirm a match
    /// when present but never establish one.
    #[serde(default)]
    pull_requests: Vec<RawRunPull>,
    #[serde(default)]
    html_url: Option<String>,
}

impl RawRun {
    fn display_name(&self) -> String {
        self.name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .or_else(|| self.display_title.clone())
            .unwrap_or_else(|| format!("#{}", self.id))
    }
}

#[derive(Debug, Deserialize)]
struct RawRunPull {
    #[serde(default)]
    number: i64,
}

/// Runs held for approval that belong to a pull request, as far as can be told.
struct HeldRuns {
    runs: Vec<RawRun>,
    incomplete: bool,
    ambiguous: bool,
}

/// Pages of held runs read before giving up — 500 runs, far past anything real.
const HELD_RUN_PAGES: u32 = 5;

/// The runs held for approval on THIS pull request's head — shared by the
/// panel (to show them) and the approval (to approve them), so the two can
/// never pick different runs.
///
/// A run belongs here only if every coordinate GitHub gives agrees: a
/// `pull_request` event, held (`action_required`), on exactly the head commit,
/// from the head's repository AND branch (two branches of one fork can point at
/// the same commit), and — where GitHub names its pull requests at all — naming
/// this one. Even then a fork's run cannot be told apart from another open pull
/// request on the same fork branch (against another base), so that case comes
/// back `ambiguous` and must not be approved from here.
///
/// The first page failing is an error (nothing is known); a later page failing
/// keeps what was read and says `incomplete`.
async fn pending_runs_for_pull(
    auth: &ResolvedAuth,
    repo: &str,
    number: i64,
    pull: &RawPull,
) -> Result<HeldRuns, ForgeError> {
    let head = pull
        .head
        .as_ref()
        .ok_or_else(|| ForgeError::Invalid("pull request has no head".into()))?;
    let sha = head
        .sha
        .as_deref()
        .map(str::to_ascii_lowercase)
        .filter(|sha| super::is_full_sha(sha))
        .ok_or_else(|| ForgeError::Invalid("pull request has no head commit".into()))?;
    // A deleted fork leaves no repository to match runs against.
    let head_repo = head
        .repo
        .as_ref()
        .and_then(|r| r.full_name.clone())
        .ok_or_else(|| ForgeError::Invalid("pull request head repository is gone".into()))?;
    let head_ref = head.ref_name.clone();

    let mut runs = Vec::new();
    let mut incomplete = false;
    for page in 1..=HELD_RUN_PAGES {
        let url = format!(
            "{}/repos/{repo}/actions/runs?head_sha={sha}&status=action_required\
             &event=pull_request&per_page=100&page={page}",
            auth.api_base
        );
        let response = match api_get(auth, &url).await {
            Ok(response) => response,
            Err(e) if page == 1 => return Err(e),
            Err(_) => {
                incomplete = true;
                break;
            }
        };
        let more = has_next_link(response.headers());
        let parsed: Result<RawRunPage, _> = response.json().await;
        let batch = match parsed {
            Ok(batch) => batch,
            Err(e) if page == 1 => {
                return Err(ForgeError::Network(format!("bad workflow runs payload: {e}")))
            }
            Err(_) => {
                incomplete = true;
                break;
            }
        };
        runs.extend(batch.workflow_runs.into_iter().filter(|run| {
            let held = run.conclusion.as_deref() == Some("action_required")
                || run.status.as_deref() == Some("action_required");
            run.id > 0
                && held
                && run.event == "pull_request"
                && run.head_sha.eq_ignore_ascii_case(&sha)
                && run.head_branch.as_deref() == Some(head_ref.as_str())
                && run
                    .head_repository
                    .as_ref()
                    .and_then(|r| r.full_name.as_deref())
                    .is_some_and(|full| super::same_repo(full, &head_repo))
                && (run.pull_requests.is_empty()
                    || run.pull_requests.iter().any(|p| p.number == number))
        }));
        if !more {
            break;
        }
        if page == HELD_RUN_PAGES {
            incomplete = true;
        }
    }

    // A run that names no pull request is only this one's if no OTHER open pull
    // request comes from the same fork branch. Failing to find out is treated
    // as ambiguous: the cost is a link to the forge instead of a button.
    let ambiguous = if runs.iter().any(|r| r.pull_requests.is_empty()) {
        let owner = head_repo.split('/').next().unwrap_or_default();
        let url = format!(
            "{}/repos/{repo}/pulls?state=open&head={}&per_page=2",
            auth.api_base,
            urlencode_query(&format!("{owner}:{head_ref}"))
        );
        match api_get(auth, &url).await {
            Ok(response) => match response.json::<Vec<serde_json::Value>>().await {
                Ok(pulls) => pulls.len() != 1
                    || pulls[0].get("number").and_then(serde_json::Value::as_i64) != Some(number),
                Err(_) => true,
            },
            Err(_) => true,
        }
    } else {
        false
    };

    Ok(HeldRuns {
        runs,
        incomplete,
        ambiguous,
    })
}

/// Whether the account may push to the repository — what approving a held run
/// requires. `None` when the repository could not be read.
async fn can_push(auth: &ResolvedAuth, repo: &str) -> Option<bool> {
    #[derive(Deserialize)]
    struct Repo {
        #[serde(default)]
        permissions: Option<Permissions>,
    }
    #[derive(Deserialize)]
    struct Permissions {
        #[serde(default)]
        admin: bool,
        #[serde(default)]
        maintain: bool,
        #[serde(default)]
        push: bool,
    }
    let url = format!("{}/repos/{repo}", auth.api_base);
    let parsed: Repo = api_get(auth, &url).await.ok()?.json().await.ok()?;
    parsed
        .permissions
        .map(|p| p.admin || p.maintain || p.push)
}

/// Approve the workflow runs held on a pull request's head — what github.com's
/// "Approve workflows to run" button does.
///
/// Guarded three ways before anything is sent:
/// - the pull request must still be open;
/// - its head must still be `expected_sha`, the commit the person reviewed —
///   a push that landed since would otherwise be approved on their behalf;
/// - the runs must be tied to this pull request alone ([`pending_runs_for_pull`]).
///
/// Each run is approved on its own and never retried; the result says which
/// went through. A refusal for want of permission on every run is the
/// specific error the panel explains, rather than a list of identical failures.
pub async fn approve_workflows(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    expected_sha: &str,
) -> Result<ForgeApproveResult, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let url = format!("{}/repos/{repo}/pulls/{number}", auth.api_base);
    let pull: RawPull = api_get(auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad pull payload: {e}")))?;
    if pull.state != "open" || pull.merged {
        return Err(ForgeError::Refused {
            i18n_key: APPROVE_NOT_OPEN_I18N_KEY,
            message: format!("pull request #{number} is no longer open"),
            forbidden: false,
        });
    }
    let head_sha = pull
        .head
        .as_ref()
        .and_then(|h| h.sha.as_deref())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if head_sha != expected_sha.to_ascii_lowercase() {
        return Err(ForgeError::Refused {
            i18n_key: APPROVE_HEAD_CHANGED_I18N_KEY,
            message: format!(
                "pull request #{number} has new commits since it was reviewed; refresh and review again"
            ),
            forbidden: false,
        });
    }
    let held = pending_runs_for_pull(auth, &repo, number, &pull).await?;
    if held.ambiguous {
        return Err(ForgeError::Refused {
            i18n_key: APPROVE_AMBIGUOUS_I18N_KEY,
            message: format!(
                "the held runs of #{number} cannot be told apart from another pull request's; \
                 approve them on the forge"
            ),
            forbidden: false,
        });
    }

    let mut approved = 0u32;
    let mut failed = Vec::new();
    let mut forbidden = 0usize;
    for run in &held.runs {
        let url = format!("{}/repos/{repo}/actions/runs/{}/approve", auth.api_base, run.id);
        match api_post(auth, &url, &serde_json::json!({})).await {
            Ok(_) => approved += 1,
            Err(e) => {
                if matches!(e, ForgeError::Auth(_)) {
                    forbidden += 1;
                }
                failed.push(ForgeApproveFailure {
                    name: run.display_name(),
                    message: e.to_string(),
                });
            }
        }
    }
    if approved == 0 && !failed.is_empty() && forbidden == failed.len() {
        return Err(ForgeError::Refused {
            i18n_key: APPROVE_FORBIDDEN_I18N_KEY,
            message: "this account may not approve workflow runs in this repository".into(),
            forbidden: true,
        });
    }
    Ok(ForgeApproveResult {
        approved,
        failed,
        incomplete: held.incomplete,
    })
}

#[derive(Debug, Deserialize)]
struct RawPullFile {
    #[serde(default)]
    filename: String,
    #[serde(default)]
    previous_filename: Option<String>,
    /// added | removed | modified | renamed | copied | changed | unchanged
    #[serde(default)]
    status: String,
    #[serde(default)]
    additions: i64,
    #[serde(default)]
    deletions: i64,
    /// Absent for a binary file — and also for a diff GitHub considers too
    /// large to inline, which is why its absence alone does not mean binary.
    #[serde(default)]
    patch: Option<String>,
}

/// One page of the files a pull request touches.
///
/// `/pulls/{n}/files`, on the core quota. GitHub serves at most 3000 files
/// across all pages, and stops offering a `rel="next"` there — so the footer
/// simply runs out, which is the same thing github.com's own "Files changed"
/// tab does.
pub async fn list_change_files(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    page: u32,
    per_page: u32,
) -> Result<ForgeChangedFileList, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let url = format!(
        "{}/repos/{repo}/pulls/{number}/files?page={page}&per_page={per_page}",
        auth.api_base
    );
    let response = api_get(auth, &url).await?;
    let has_next = has_next_link(response.headers());
    let raw: Vec<RawPullFile> = response
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad pull files payload: {e}")))?;
    Ok(ForgeChangedFileList {
        files: raw
            .into_iter()
            .map(|file| {
                // No patch AND nothing counted on either side: a text file with
                // a diff too large to inline still reports its line counts, so
                // this is the pair that says "there is nothing textual here".
                let binary = file.patch.is_none() && file.additions == 0 && file.deletions == 0;
                ForgeChangedFile {
                    status: file_status(&file.status),
                    previous_path: file
                        .previous_filename
                        .filter(|previous| !previous.is_empty()),
                    path: file.filename,
                    additions: (!binary).then_some(file.additions),
                    deletions: (!binary).then_some(file.deletions),
                    binary,
                    // An empty patch is dropped rather than passed on: a file
                    // GitHub sent `""` for has nothing to open onto, and a row
                    // that offered the reveal anyway would open onto nothing.
                    patch: file.patch.filter(|patch| !patch.is_empty()),
                }
            })
            .collect(),
        page,
        per_page,
        has_next,
    })
}

/// GitHub's seven file statuses, mapped onto the four a reader distinguishes.
/// `copied` reads as an addition (the path is new); `changed` and `unchanged`
/// are modifications with and without content, and neither warrants its own
/// glyph.
fn file_status(raw: &str) -> ForgeFileStatus {
    match raw {
        "added" | "copied" => ForgeFileStatus::Added,
        "removed" => ForgeFileStatus::Removed,
        "renamed" => ForgeFileStatus::Renamed,
        _ => ForgeFileStatus::Modified,
    }
}

// ── merging ─────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct RawRepoSettings {
    /// All three default to TRUE on a repository, and `#[serde(default)]` would
    /// default them to false — which would answer "no methods permitted" for
    /// any payload that surprised us. `Option` keeps "GitHub did not say"
    /// distinguishable from "GitHub said no".
    #[serde(default)]
    allow_merge_commit: Option<bool>,
    #[serde(default)]
    allow_squash_merge: Option<bool>,
    #[serde(default)]
    allow_rebase_merge: Option<bool>,
}

/// Which merge methods this repository permits.
///
/// `GET /repos/{o}/{r}` — one core-quota request, asked only when the panel is
/// about to offer the button. A repository can forbid any of the three, and
/// GitHub answers a forbidden one with `405 Method Not Allowed` at merge time;
/// a menu built without this would offer entries that can only fail.
///
/// A token that reads the pull request but not the repository's settings is not
/// an error here — [`ForgeMergeOptions::unknown`] is a menu with one safe entry,
/// which is a better answer than no button at all.
pub async fn merge_options(
    auth: &ResolvedAuth,
    owner_repo: &str,
) -> Result<ForgeMergeOptions, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    let url = format!("{}/repos/{repo}", auth.api_base);
    let raw: RawRepoSettings = api_get(auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad repository payload: {e}")))?;

    // Absent reads as PERMITTED: every one of these defaults to true on a new
    // repository, and an old GitHub Enterprise that omits the key entirely
    // permits all three. Dropping a method GitHub would have accepted is the
    // failure that has no recovery in the UI.
    let allowed = |flag: Option<bool>| flag.unwrap_or(true);
    let methods: Vec<ForgeMergeMethod> = [
        (ForgeMergeMethod::Merge, raw.allow_merge_commit),
        (ForgeMergeMethod::Squash, raw.allow_squash_merge),
        (ForgeMergeMethod::Rebase, raw.allow_rebase_merge),
    ]
    .into_iter()
    .filter(|(_, flag)| allowed(*flag))
    .map(|(method, _)| method)
    .collect();

    Ok(ForgeMergeOptions {
        // A repository CAN have all three turned off (it is then merged only
        // through a merge queue or the command line), and an empty list is the
        // honest answer — the panel reads it as "offer the safe default and let
        // GitHub refuse", which is what would happen anyway.
        default_method: methods.first().copied().unwrap_or(ForgeMergeMethod::Merge),
        methods,
        // Not a question here: GitHub's `merge` writes a merge commit, and the
        // other two shapes are their own methods rather than a repository
        // setting that reinterprets this one (which is GitLab's model).
        merge_strategy: ForgeMergeStrategy::MergeCommit,
    })
}

/// Merge one pull request, and hand back the row the forge now serves.
///
/// Two requests, and the second is why the return is an `Option`. `PUT
/// /pulls/{n}/merge` answers with `{sha, merged, message}` — not with the pull
/// request — so the row the panel and the list adopt has to be re-read. The
/// re-read goes through `RawIssue` exactly as [`set_item_state`] does, because
/// the pull object carries `merged_at` at the TOP level and that timestamp is
/// the only thing that tells a merged pull request from a closed one (GitHub
/// has no merged state; see [`RawIssue::into_row`]).
///
/// `Ok(None)` means IT MERGED AND THE RE-READ FAILED. That is not an error, and
/// making it one was a real bug: the merge is irreversible and already done, so
/// a network blip on the second request would have reported a completed merge
/// as a failure and invited the user to do it again.
///
/// `head_sha`, when given, is the commit the caller was looking at. GitHub
/// refuses with a 409 ("Head branch was modified. Review and try the merge
/// again.") if the branch has moved since — which is the entire point, and a
/// sentence good enough to show as-is.
pub async fn merge_change(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    method: ForgeMergeMethod,
    head_sha: Option<&str>,
) -> Result<Option<ForgeIssueRow>, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let url = format!("{}/repos/{repo}/pulls/{number}/merge", auth.api_base);
    let mut payload = serde_json::json!({ "merge_method": method.github_method() });
    if let Some(sha) = head_sha {
        payload["sha"] = serde_json::Value::String(sha.to_string());
    }
    // The response body is read and dropped on purpose: `merged` in it is
    // always true for a 2xx, and everything the panel shows comes from the row
    // below. A 405 (not mergeable, or this method is forbidden here) and a 409
    // (the branch moved) have already become `ForgeError::Api` with GitHub's
    // own sentence in them.
    api_put(auth, &url, &payload).await?;

    // Past this line the change HAS landed, so nothing below may return `Err`.
    let url = format!("{}/repos/{repo}/pulls/{number}", auth.api_base);
    let raw: Option<RawIssue> = async { api_get(auth, &url).await.ok()?.json().await.ok() }.await;
    Ok(raw.map(|raw| raw.into_row(true)))
}

/// Whether GitHub's `Link` header offers a `rel="next"`.
///
/// The alternative — "the page came back full, so there is probably more" —
/// promises a next page that is empty whenever the total is an exact multiple
/// of the page size, which for a page size of 20 is every twentieth thread.
fn has_next_link(headers: &reqwest::header::HeaderMap) -> bool {
    headers
        .get_all("link")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(|header| {
            header.split(',').any(|part| {
                // `<url>; rel="next"` — the quotes are what keep this from
                // matching `rel="next-something"` if one ever appeared.
                part.split(';')
                    .skip(1)
                    .any(|param| param.trim().eq_ignore_ascii_case("rel=\"next\""))
            })
        })
}

/// `GET {api_base}/user` → login, cached per `(api_base, account)` — resolving
/// it on every "assigned to me" page would waste a rate-limit point per click.
static LOGIN_CACHE: LazyLock<RwLock<HashMap<String, String>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

async fn current_login(auth: &ResolvedAuth) -> Result<String, ForgeError> {
    let cache_key = format!("{}\n{}", auth.api_base, auth.account_id);
    if let Some(hit) = LOGIN_CACHE.read().ok().and_then(|c| c.get(&cache_key).cloned()) {
        return Ok(hit);
    }
    #[derive(Deserialize)]
    struct User {
        login: String,
    }
    let user: User = api_get(auth, &format!("{}/user", auth.api_base))
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad /user payload: {e}")))?;
    if let Ok(mut cache) = LOGIN_CACHE.write() {
        cache.insert(cache_key, user.login.clone());
    }
    Ok(user.login)
}

/// Result of an HTTP GET that may carry `If-None-Match`.
pub enum ConditionalResponse {
    NotModified,
    Ok {
        response: reqwest::Response,
        etag: Option<String>,
    },
}

/// Authenticated conditional GET using `If-None-Match`. A `304 Not Modified`
/// returns [`ConditionalResponse::NotModified`] without consuming GitHub's
/// primary REST rate limit.
pub async fn api_get_conditional(
    auth: &ResolvedAuth,
    url: &str,
    etag: Option<&str>,
) -> Result<ConditionalResponse, ForgeError> {
    let mut req = super::http_client()?
        .get(url)
        .header("Authorization", format!("Bearer {}", auth.token))
        .header("User-Agent", "codeg")
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");
    if let Some(tag) = etag.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(reqwest::header::IF_NONE_MATCH, tag);
    }
    let response = req
        .send()
        .await
        .map_err(|e| ForgeError::Network(e.to_string()))?;
    let status = response.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        return Ok(ConditionalResponse::NotModified);
    }
    if status.is_success() {
        let next_etag = response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        return Ok(ConditionalResponse::Ok {
            response,
            etag: next_etag,
        });
    }
    Err(classify_failure(status.as_u16(), response).await)
}

/// One GitHub Actions job summary inside a workflow run.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ForgeWorkflowJob {
    pub id: i64,
    pub name: String,
    pub status: String,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub failed_steps: Vec<String>,
}

/// GitHub Actions workflow run detail returned by [`workflow_run_detail`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ForgeWorkflowRunDetail {
    pub id: i64,
    pub name: String,
    #[serde(default)]
    pub workflow_name: Option<String>,
    #[serde(default)]
    pub run_number: Option<i64>,
    #[serde(default)]
    pub event: Option<String>,
    pub status: String,
    #[serde(default)]
    pub conclusion: Option<String>,
    #[serde(default)]
    pub head_branch: Option<String>,
    #[serde(default)]
    pub head_sha: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub jobs: Vec<ForgeWorkflowJob>,
    #[serde(default)]
    pub etag: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawWorkflowRunDetail {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    display_title: Option<String>,
    #[serde(default)]
    run_number: Option<i64>,
    #[serde(default)]
    event: Option<String>,
    #[serde(default)]
    status: String,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    head_branch: Option<String>,
    #[serde(default)]
    head_sha: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawWorkflowRunListPage {
    #[serde(default)]
    workflow_runs: Vec<RawWorkflowRunDetail>,
}

#[derive(Debug, Deserialize)]
struct RawWorkflowJobStep {
    #[serde(default)]
    name: String,
    #[serde(default)]
    conclusion: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawWorkflowJob {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    name: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    conclusion: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    steps: Vec<RawWorkflowJobStep>,
}

#[derive(Debug, Deserialize)]
struct RawWorkflowJobsPage {
    #[serde(default)]
    jobs: Vec<RawWorkflowJob>,
}

/// Fetch a GitHub Actions workflow run with optional `ETag` conditional check.
/// Returns `Ok(None)` when the server answers `304 Not Modified`.
#[codeg_macros::boxed_async]
pub async fn workflow_run_detail(
    auth: &ResolvedAuth,
    owner_repo: &str,
    run_id: i64,
    etag: Option<&str>,
    fetch_jobs_when_completed: bool,
) -> Result<Option<ForgeWorkflowRunDetail>, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if run_id <= 0 {
        return Err(ForgeError::Invalid(format!("bad workflow run id: {run_id}")));
    }
    let url = format!("{}/repos/{repo}/actions/runs/{run_id}", auth.api_base);
    let (response, next_etag) = match api_get_conditional(auth, &url, etag).await? {
        ConditionalResponse::NotModified => return Ok(None),
        ConditionalResponse::Ok { response, etag } => (response, etag),
    };
    let raw: RawWorkflowRunDetail = response
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad workflow run payload: {e}")))?;

    let mut jobs = Vec::new();
    if fetch_jobs_when_completed && raw.status == "completed" {
        let jobs_url = format!(
            "{}/repos/{repo}/actions/runs/{run_id}/jobs?per_page=100",
            auth.api_base
        );
        if let Ok(resp) = api_get(auth, &jobs_url).await {
            if let Ok(page) = resp.json::<RawWorkflowJobsPage>().await {
                jobs = page
                    .jobs
                    .into_iter()
                    .map(|j| {
                        let failed_steps = j
                            .steps
                            .into_iter()
                            .filter(|s| {
                                matches!(
                                    s.conclusion.as_deref(),
                                    Some("failure" | "timed_out" | "cancelled")
                                )
                            })
                            .map(|s| s.name)
                            .collect();
                        ForgeWorkflowJob {
                            id: j.id,
                            name: j.name,
                            status: j.status,
                            conclusion: j.conclusion,
                            html_url: j.html_url.as_deref().and_then(sanitize_web_url),
                            failed_steps,
                        }
                    })
                    .collect();
            }
        }
    }

    let workflow_name = raw.name.filter(|s| !s.trim().is_empty());
    let name = raw
        .display_title
        .filter(|s| !s.trim().is_empty())
        .or_else(|| workflow_name.clone())
        .unwrap_or_else(|| format!("Run #{run_id}"));

    Ok(Some(ForgeWorkflowRunDetail {
        id: if raw.id > 0 { raw.id } else { run_id },
        name,
        workflow_name,
        run_number: raw.run_number,
        event: raw.event.filter(|s| !s.trim().is_empty()),
        status: raw.status,
        conclusion: raw.conclusion.filter(|s| !s.trim().is_empty()),
        head_branch: raw.head_branch.filter(|s| !s.trim().is_empty()),
        head_sha: raw.head_sha.filter(|s| !s.trim().is_empty()),
        html_url: raw.html_url.as_deref().and_then(sanitize_web_url),
        updated_at: raw.updated_at.filter(|s| !s.trim().is_empty()),
        jobs,
        etag: next_etag,
    }))
}

/// Resolve the most relevant workflow run id for `(owner_repo, branch,
/// workflow_hint)`. Prefers an active (`status != "completed"`) matching run;
/// otherwise falls back to the newest matching run.
#[codeg_macros::boxed_async]
pub async fn latest_workflow_run_id(
    auth: &ResolvedAuth,
    owner_repo: &str,
    branch: Option<&str>,
    workflow_hint: Option<&str>,
) -> Result<Option<i64>, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    let mut url = format!("{}/repos/{repo}/actions/runs?per_page=20", auth.api_base);
    if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&branch=");
        url.push_str(&urlencode_query(b));
    }
    let page: RawWorkflowRunListPage = api_get(auth, &url)
        .await?
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad workflow runs payload: {e}")))?;
    let hint = workflow_hint
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let matches_hint = |r: &RawWorkflowRunDetail| -> bool {
        let Some(needle) = hint.as_deref() else {
            return true;
        };
        let in_name = r
            .name
            .as_deref()
            .is_some_and(|n| n.to_ascii_lowercase().contains(needle));
        let in_path = r.path.as_deref().is_some_and(|p| {
            let file = p.rsplit('/').next().unwrap_or(p);
            file.to_ascii_lowercase().contains(needle)
        });
        in_name || in_path
    };
    let mut matching = page.workflow_runs.into_iter().filter(matches_hint);
    let mut first_completed = None;
    for run in matching.by_ref() {
        if run.id <= 0 {
            continue;
        }
        if run.status != "completed" {
            return Ok(Some(run.id));
        }
        if first_completed.is_none() {
            first_completed = Some(run.id);
        }
    }
    Ok(first_completed)
}

/// Conditional pull-request payload used by the session forge-watch poller.
#[derive(Debug, Clone)]
pub struct WatchPullPayload {
    pub title: Option<String>,
    pub html_url: Option<String>,
    pub state: String,
    pub draft: bool,
    pub head_sha: Option<String>,
    pub mergeable: Option<bool>,
    pub merge_state: Option<String>,
    pub updated_at: Option<String>,
    pub etag: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawWatchPull {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    merged: bool,
    #[serde(default)]
    mergeable: Option<bool>,
    #[serde(default)]
    mergeable_state: Option<String>,
    #[serde(default)]
    head: Option<RawPullRef>,
    #[serde(default)]
    updated_at: Option<String>,
}

/// Read a GitHub PR with optional `ETag`. Returns `Ok(None)` on `304 Not Modified`.
#[codeg_macros::boxed_async]
pub async fn watch_pull_conditional(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    etag: Option<&str>,
) -> Result<Option<WatchPullPayload>, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if number <= 0 {
        return Err(ForgeError::Invalid(format!("bad work item number: {number}")));
    }
    let url = format!("{}/repos/{repo}/pulls/{number}", auth.api_base);
    let (response, next_etag) = match api_get_conditional(auth, &url, etag).await? {
        ConditionalResponse::NotModified => return Ok(None),
        ConditionalResponse::Ok { response, etag } => (response, etag),
    };
    let raw: RawWatchPull = response
        .json()
        .await
        .map_err(|e| ForgeError::Network(format!("bad pull payload: {e}")))?;
    Ok(Some(WatchPullPayload {
        title: raw.title.filter(|s| !s.trim().is_empty()),
        html_url: raw.html_url.as_deref().and_then(sanitize_web_url),
        state: if raw.merged {
            "merged".to_string()
        } else {
            raw.state
        },
        draft: raw.draft,
        head_sha: raw.head.and_then(|h| h.sha).filter(|s| !s.trim().is_empty()),
        mergeable: raw.mergeable,
        merge_state: raw.mergeable_state.filter(|s| !s.trim().is_empty()),
        updated_at: raw.updated_at.filter(|s| !s.trim().is_empty()),
        etag: next_etag,
    }))
}

/// Conditional read result for a commit's GitHub check runs and commit
/// statuses. Each endpoint carries its own ETag so a `304` on `/check-runs`
/// never masks transitions reported on `/status`.
#[derive(Debug, Clone)]
pub struct WatchHeadChecksResult {
    pub available: bool,
    /// `Some((checks, partial, next_etag))` on 200 OK; `None` on 304 Not Modified.
    pub check_runs: Option<(Vec<ForgeCheck>, bool, Option<String>)>,
    /// `Some((checks, partial, next_etag))` on 200 OK; `None` on 304 Not Modified.
    pub statuses: Option<(Vec<ForgeCheck>, bool, Option<String>)>,
}

/// Conditional read of a commit's GitHub check runs and commit statuses with
/// independent ETags.
#[codeg_macros::boxed_async]
pub async fn watch_head_checks_conditional(
    auth: &ResolvedAuth,
    owner_repo: &str,
    sha: &str,
    check_runs_etag: Option<&str>,
    status_etag: Option<&str>,
) -> Result<WatchHeadChecksResult, ForgeError> {
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    if sha.is_empty() || !sha.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Ok(WatchHeadChecksResult {
            available: false,
            check_runs: None,
            statuses: None,
        });
    }
    let url = format!(
        "{}/repos/{repo}/commits/{sha}/check-runs?per_page={LABEL_PAGE_SIZE}",
        auth.api_base
    );
    let check_runs = match api_get_conditional(auth, &url, check_runs_etag).await? {
        ConditionalResponse::NotModified => None,
        ConditionalResponse::Ok {
            response,
            etag: next_etag,
        } => {
            let page: RawCheckRunPage = response
                .json()
                .await
                .map_err(|e| ForgeError::Network(format!("bad check-runs payload: {e}")))?;
            let more = page.total_count.is_some_and(|n| n > page.check_runs.len());
            let actions_suites = github_actions_suite_ids(&page.check_runs);
            let superseded_suites = if actions_suites.len() >= 2 {
                fetch_superseded_actions_suites(auth, &repo, sha, &actions_suites).await
            } else {
                HashSet::new()
            };
            let checks: Vec<ForgeCheck> = page
                .check_runs
                .into_iter()
                .filter(|run| {
                    !(is_github_actions_run(run)
                        && run
                            .check_suite
                            .as_ref()
                            .and_then(|suite| suite.id)
                            .is_some_and(|id| superseded_suites.contains(&id)))
                })
                .map(|run| ForgeCheck {
                    id: format!("run-{}", run.id),
                    state: check_run_state(&run.status, run.conclusion.as_deref()),
                    summary: run
                        .output
                        .and_then(|o| o.title)
                        .filter(|title| !title.trim().is_empty()),
                    url: run.html_url.as_deref().and_then(sanitize_web_url),
                    name: run.name,
                    allow_failure: false,
                })
                .collect();
            Some((checks, more, next_etag))
        }
    };

    let status_url = format!(
        "{}/repos/{repo}/commits/{sha}/status?per_page={LABEL_PAGE_SIZE}",
        auth.api_base
    );
    let statuses = match api_get_conditional(auth, &status_url, status_etag).await {
        Ok(ConditionalResponse::NotModified) => None,
        Ok(ConditionalResponse::Ok {
            response,
            etag: next_etag,
        }) => match response.json::<RawCombinedStatus>().await {
            Ok(combined) => {
                let more = combined
                    .total_count
                    .is_some_and(|n| n > combined.statuses.len());
                let checks = combined
                    .statuses
                    .into_iter()
                    .map(|status| ForgeCheck {
                        id: format!("status-{}", status.id),
                        state: commit_status_state(&status.state),
                        summary: status.description.filter(|d| !d.trim().is_empty()),
                        url: status.target_url.as_deref().and_then(sanitize_web_url),
                        name: status.context,
                        allow_failure: false,
                    })
                    .collect();
                Some((checks, more, next_etag))
            }
            Err(_) => None,
        },
        Err(
            err @ (ForgeError::RateLimited { .. }
            | ForgeError::Auth(_)
            | ForgeError::NoAccount { .. }),
        ) => return Err(err),
        Err(_) => None,
    };

    Ok(WatchHeadChecksResult {
        available: true,
        check_runs,
        statuses,
    })
}

#[derive(Debug, Deserialize)]
struct RawWatchUser {
    #[serde(default)]
    login: String,
    #[serde(default, rename = "type")]
    kind: Option<String>,
}

impl RawWatchUser {
    fn is_bot(&self) -> bool {
        self.kind.as_deref() == Some("Bot") || self.login.ends_with("[bot]")
    }
}

#[derive(Debug, Deserialize)]
struct RawWatchReview {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    user: Option<RawWatchUser>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    state: String,
    #[serde(default)]
    submitted_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawWatchComment {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    user: Option<RawWatchUser>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    line: Option<i64>,
    #[serde(default)]
    original_line: Option<i64>,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
}

const WATCH_FEEDBACK_MAX_PAGES: u32 = 10;

/// Per-page conditional ETag state for one GitHub PR feedback collection.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WatchFeedbackPageState {
    pub etags: BTreeMap<u32, String>,
    pub full_pages: BTreeSet<u32>,
}

/// Paginated conditional read result for one GitHub PR feedback collection.
#[derive(Debug, Clone)]
pub struct WatchFeedbackCollectionResult {
    pub modified: bool,
    pub items: Vec<super::feedback::FeedbackItem>,
    pub state: WatchFeedbackPageState,
}

/// Conditional paginated read of a single GitHub PR feedback collection
/// (`issue_comments`, `reviews`, or `line_comments`). Follows pages while prior
/// or freshly fetched pages are full (`100` items) so item 101+ is never lost.
#[codeg_macros::boxed_async]
pub async fn watch_feedback_collection_conditional(
    auth: &ResolvedAuth,
    owner_repo: &str,
    number: i64,
    collection: &str,
    prev_state: &WatchFeedbackPageState,
) -> Result<WatchFeedbackCollectionResult, ForgeError> {
    use super::feedback::{FeedbackItem, FeedbackKind, ReviewVerdict, FEEDBACK_BODY_CAP};
    let repo = super::normalize_repo(owner_repo)
        .ok_or_else(|| ForgeError::Invalid(format!("bad repository path: {owner_repo}")))?;
    let base_url = match collection {
        "issue_comments" => format!(
            "{}/repos/{repo}/issues/{number}/comments?per_page=100",
            auth.api_base
        ),
        "reviews" => format!(
            "{}/repos/{repo}/pulls/{number}/reviews?per_page=100",
            auth.api_base
        ),
        "line_comments" => format!(
            "{}/repos/{repo}/pulls/{number}/comments?sort=created&direction=desc&per_page=100",
            auth.api_base
        ),
        other => {
            return Err(ForgeError::Invalid(format!(
                "unknown feedback collection: {other}"
            )))
        }
    };

    let mut next_state = prev_state.clone();
    let mut items = Vec::new();
    let mut modified = false;

    for page in 1..=WATCH_FEEDBACK_MAX_PAGES {
        let url = format!("{base_url}&page={page}");
        let prev_etag = prev_state.etags.get(&page).map(String::as_str);
        match api_get_conditional(auth, &url, prev_etag).await? {
            ConditionalResponse::NotModified => {
                if prev_state.full_pages.contains(&page) {
                    continue;
                }
                break;
            }
            ConditionalResponse::Ok {
                response,
                etag: next_etag,
            } => {
                modified = true;
                if let Some(etag) = next_etag {
                    next_state.etags.insert(page, etag);
                } else {
                    next_state.etags.remove(&page);
                }
                let is_full = if collection == "reviews" {
                    let rows: Vec<RawWatchReview> = response
                        .json()
                        .await
                        .map_err(|e| ForgeError::Network(format!("bad reviews payload: {e}")))?;
                    let full = rows.len() >= 100;
                    items.extend(rows.into_iter().filter_map(|r| {
                        let verdict = match r.state.as_str() {
                            "APPROVED" => ReviewVerdict::Approved,
                            "CHANGES_REQUESTED" => ReviewVerdict::ChangesRequested,
                            "COMMENTED" => ReviewVerdict::Commented,
                            "DISMISSED" => ReviewVerdict::Dismissed,
                            _ => return None,
                        };
                        Some(FeedbackItem {
                            id: format!("review:{}", r.id),
                            kind: FeedbackKind::Review,
                            bot: r.user.as_ref().is_some_and(RawWatchUser::is_bot),
                            author: r.user.map(|u| u.login).filter(|l| !l.is_empty()),
                            author_id: None,
                            association: None,
                            verdict: Some(verdict),
                            body: truncate_chars(
                                r.body.as_deref().unwrap_or_default().trim(),
                                FEEDBACK_BODY_CAP,
                            ),
                            path: None,
                            line: None,
                            at: r.submitted_at,
                            updated_at: None,
                            url: r.html_url,
                        })
                    }));
                    full
                } else {
                    let kind = if collection == "line_comments" {
                        FeedbackKind::Line
                    } else {
                        FeedbackKind::Comment
                    };
                    let prefix = if kind == FeedbackKind::Line {
                        "line"
                    } else {
                        "comment"
                    };
                    let rows: Vec<RawWatchComment> = response
                        .json()
                        .await
                        .map_err(|e| ForgeError::Network(format!("bad comments payload: {e}")))?;
                    let full = rows.len() >= 100;
                    items.extend(rows.into_iter().map(|c| FeedbackItem {
                        id: format!("{prefix}:{}", c.id),
                        kind,
                        bot: c.user.as_ref().is_some_and(RawWatchUser::is_bot),
                        author: c.user.map(|u| u.login).filter(|l| !l.is_empty()),
                        author_id: None,
                        association: None,
                        verdict: None,
                        body: truncate_chars(
                            c.body.as_deref().unwrap_or_default().trim(),
                            FEEDBACK_BODY_CAP,
                        ),
                        path: c.path,
                        line: c.line.or(c.original_line),
                        at: c.created_at,
                        updated_at: c.updated_at,
                        url: c.html_url,
                    }));
                    full
                };

                if is_full {
                    next_state.full_pages.insert(page);
                } else {
                    next_state.full_pages.remove(&page);
                    next_state.etags.retain(|&p, _| p <= page);
                    next_state.full_pages.retain(|&p| p < page);
                    break;
                }
            }
        }
    }

    Ok(WatchFeedbackCollectionResult {
        modified,
        items,
        state: next_state,
    })
}

/// Authenticated GET with the standard GitHub headers; non-2xx classified into
/// `ForgeError` (rate limits distinguished from plain auth failures).
pub async fn api_get(
    auth: &ResolvedAuth,
    url: &str,
) -> Result<reqwest::Response, ForgeError> {
    let response = super::http_client()?
        .get(url)
        .header("Authorization", format!("Bearer {}", auth.token))
        .header("User-Agent", "codeg")
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|e| ForgeError::Network(e.to_string()))?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    Err(classify_failure(status.as_u16(), response).await)
}

/// Authenticated POST with the same headers and the same failure taxonomy as
/// [`api_get`]. Writes are never retried here: a retried create could open a
/// duplicate pull request, so the caller decides.
pub async fn api_post(
    auth: &ResolvedAuth,
    url: &str,
    body: &serde_json::Value,
) -> Result<reqwest::Response, ForgeError> {
    send(super::http_client()?.post(url), auth, body).await
}

/// Authenticated PATCH — how GitHub spells "edit an existing thing", and the
/// only method that changes an item's state.
pub async fn api_patch(
    auth: &ResolvedAuth,
    url: &str,
    body: &serde_json::Value,
) -> Result<reqwest::Response, ForgeError> {
    send(super::http_client()?.patch(url), auth, body).await
}

/// Authenticated PUT. GitHub reserves this for the handful of endpoints that
/// REPLACE rather than edit — merging a pull request is one — and answers PATCH
/// on them with a 404, so it is not interchangeable with [`api_patch`].
pub async fn api_put(
    auth: &ResolvedAuth,
    url: &str,
    body: &serde_json::Value,
) -> Result<reqwest::Response, ForgeError> {
    send(super::http_client()?.put(url), auth, body).await
}

/// The headers and failure taxonomy every write shares. Writes are never
/// retried here: a retried create could open a duplicate pull request or post
/// a comment twice, so the caller decides.
async fn send(
    request: reqwest::RequestBuilder,
    auth: &ResolvedAuth,
    body: &serde_json::Value,
) -> Result<reqwest::Response, ForgeError> {
    let response = request
        .header("Authorization", format!("Bearer {}", auth.token))
        .header("User-Agent", "codeg")
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .json(body)
        .send()
        .await
        .map_err(|e| ForgeError::Network(e.to_string()))?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    Err(classify_failure(status.as_u16(), response).await)
}

async fn classify_failure(status: u16, response: reqwest::Response) -> ForgeError {
    let retry_after = response
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    let primary_exhausted = response
        .headers()
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim() == "0");
    match status {
        429 => ForgeError::RateLimited { retry_after },
        403 if retry_after.is_some() || primary_exhausted => {
            ForgeError::RateLimited { retry_after }
        }
        401 | 403 => ForgeError::Auth(format!("GitHub returned {status}")),
        404 => ForgeError::NotFound,
        _ => {
            let host = response
                .url()
                .host_str()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let message: String = response
                .text()
                .await
                .unwrap_or_default()
                .chars()
                .take(300)
                .collect();
            // A GitLab asked for GitHub Enterprise's `/api/v3` says so in
            // as many words. That is not an API error to report — it is the
            // instance identifying itself, and the only sane response is to
            // believe it and stop calling this host a GitHub.
            if status == 410 && message.contains("API V3 is no longer supported") {
                super::auth::remember_forge(&host, ForgeProvider::GitLab);
                return ForgeError::WrongForge {
                    host,
                    detected: ForgeProvider::GitLab,
                };
            }
            ForgeError::Api { status, message }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Query;
    use axum::http::HeaderMap;
    use axum::routing::get;
    use axum::Json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn auth_for(api_base: String) -> ResolvedAuth {
        ResolvedAuth {
            provider: super::super::ForgeProvider::GitHub,
            server_host: "github.test".into(),
            api_base,
            account_id: "acc-test".into(),
            username: "alice".into(),
            avatar_url: Some("https://avatars.github.test/u/1".into()),
            token: "tok-test".into(),
            scopes: vec!["repo".into()],
        }
    }

    /// A search hit. `merged_at` only ever appears inside `pull_request`, which
    /// is also the key that marks the hit as a pull request at all.
    fn hit(number: i64, kind: Kind) -> serde_json::Value {
        let mut v = serde_json::json!({
            "number": number,
            "title": format!("item {number}"),
            "body": format!("body {number}"),
            "state": "open",
            "comments": number,
            "updated_at": "2026-08-17T00:00:00Z",
            "html_url": format!("https://github.test/acme/app/issues/{number}"),
            "user": { "login": "alice", "avatar_url": "https://avatars.github.test/u/1" },
            // Bare six-digit hex, GitHub's own spelling — no leading `#`.
            "labels": [ { "name": "bug", "color": "D73A4A" }, { "name": "" } ],
        });
        match kind {
            Kind::Issue => {}
            Kind::OpenPr => v["pull_request"] = serde_json::json!({ "merged_at": null }),
            Kind::DraftPr => {
                v["draft"] = serde_json::json!(true);
                v["pull_request"] = serde_json::json!({ "merged_at": null });
            }
            Kind::MergedPr => {
                v["state"] = serde_json::json!("closed");
                v["pull_request"] =
                    serde_json::json!({ "merged_at": "2026-08-16T00:00:00Z" });
            }
            Kind::ClosedPr => {
                v["state"] = serde_json::json!("closed");
                v["pull_request"] = serde_json::json!({ "merged_at": null });
            }
        }
        v
    }

    #[derive(Clone, Copy)]
    enum Kind {
        Issue,
        OpenPr,
        DraftPr,
        MergedPr,
        ClosedPr,
    }

    /// The last `q` / `page` / `per_page` the mock was asked for, so a test can
    /// assert what actually went over the wire rather than infer it.
    #[derive(Default)]
    struct LastQuery {
        q: String,
        page: String,
        per_page: String,
        advanced_search: String,
        sort: String,
        order: String,
    }

    /// One mock GitHub search API on an OS-assigned port. Returns the api_base,
    /// the `/user` hit counter and the recorded query params.
    async fn mock_api() -> (String, Arc<AtomicUsize>, Arc<RwLock<LastQuery>>) {
        let user_hits = Arc::new(AtomicUsize::new(0));
        let hits = user_hits.clone();
        let seen = Arc::new(RwLock::new(LastQuery::default()));
        let recorder = seen.clone();
        let app = axum::Router::new()
            .route(
                "/search/issues",
                get(move |Query(params): Query<HashMap<String, String>>| {
                    let recorder = recorder.clone();
                    async move {
                        let q = params.get("q").cloned().unwrap_or_default();
                        if let Ok(mut slot) = recorder.write() {
                            *slot = LastQuery {
                                q: q.clone(),
                                page: params.get("page").cloned().unwrap_or_default(),
                                per_page: params.get("per_page").cloned().unwrap_or_default(),
                                advanced_search: params
                                    .get("advanced_search")
                                    .cloned()
                                    .unwrap_or_default(),
                                sort: params.get("sort").cloned().unwrap_or_default(),
                                order: params.get("order").cloned().unwrap_or_default(),
                            };
                        }
                        // The mock answers the QUERY, the way search does — no
                        // client-side splitting is involved any more.
                        let items = if q.contains("assignee:alice") {
                            vec![hit(9, Kind::Issue)]
                        } else if q.contains("is:pr") {
                            vec![
                                hit(2, Kind::OpenPr),
                                hit(4, Kind::DraftPr),
                                hit(6, Kind::MergedPr),
                                hit(8, Kind::ClosedPr),
                            ]
                        } else {
                            vec![hit(1, Kind::Issue), hit(3, Kind::Issue)]
                        };
                        Json(serde_json::json!({
                            "total_count": 57,
                            "incomplete_results": false,
                            "items": items,
                        }))
                    }
                }),
            )
            .route(
                "/user",
                get(move || {
                    hits.fetch_add(1, Ordering::SeqCst);
                    async { Json(serde_json::json!({ "login": "alice" })) }
                }),
            )
            .route(
                // The repository path goes into the PATH here, lowercased by
                // `normalize_repo` — an `Acme/App` request must land on this.
                "/repos/acme/app/labels",
                get(|| async {
                    Json(serde_json::json!([
                        { "name": "bug", "color": "d73a4a" },
                        // No colour GitHub could have sent — a label written
                        // through some other tool. The name still filters.
                        { "name": "help wanted", "color": "rebeccapurple" },
                        { "name": "" },
                    ]))
                }),
            )
            .route(
                // Comments for BOTH kinds — a pull request is an issue here.
                // Page 1 offers a `Link: rel="next"`, page 2 does not, which is
                // the only signal the client is allowed to page on.
                "/repos/acme/app/issues/42/comments",
                get(|Query(params): Query<HashMap<String, String>>| async move {
                    let page = params.get("page").cloned().unwrap_or_default();
                    let body = if page == "2" {
                        serde_json::json!([{
                            "id": 3,
                            "body": "second page",
                            "created_at": "2026-08-21T00:00:00Z",
                            "updated_at": "2026-08-21T00:00:00Z",
                            "html_url": "https://github.test/acme/app/issues/42#issuecomment-3",
                            "user": { "login": "hubot", "avatar_url": "javascript:alert(1)" },
                        }])
                    } else {
                        serde_json::json!([
                            {
                                "id": 1,
                                "body": "cannot reproduce",
                                "created_at": "2026-08-20T00:00:00Z",
                                // Stamped on creation — NOT an edit.
                                "updated_at": "2026-08-20T00:00:00Z",
                                "html_url": "https://github.test/acme/app/issues/42#issuecomment-1",
                                "user": {
                                    "login": "alice",
                                    "avatar_url": "https://avatars.github.test/u/1",
                                },
                            },
                            {
                                "id": 2,
                                "body": "reworded",
                                "created_at": "2026-08-20T00:00:00Z",
                                "updated_at": "2026-08-20T09:00:00Z",
                                "html_url": "https://github.test/acme/app/issues/42#issuecomment-2",
                                // A comment whose author is gone (deleted
                                // account) — GitHub sends `user: null`.
                                "user": null,
                            },
                        ])
                    };
                    let mut headers = HeaderMap::new();
                    if page != "2" {
                        headers.insert(
                            "link",
                            "<http://x/repos/acme/app/issues/42/comments?page=2>; rel=\"next\", \
                             <http://x/repos/acme/app/issues/42/comments?page=9>; rel=\"last\""
                                .parse()
                                .unwrap(),
                        );
                    }
                    (headers, Json(body))
                }),
            )
            .route(
                "/huge/repos/acme/app/labels",
                get(|| async {
                    let full: Vec<serde_json::Value> = (0..LABEL_PAGE_SIZE)
                        .map(|i| serde_json::json!({ "name": format!("label-{i}") }))
                        .collect();
                    Json(serde_json::Value::Array(full))
                }),
            )
            .route(
                // A repository with more matches than search will paginate.
                "/huge/search/issues",
                get(|| async {
                    Json(serde_json::json!({
                        "total_count": 24_000,
                        "incomplete_results": true,
                        "items": [],
                    }))
                }),
            )
            .route(
                "/limited/search/issues",
                get(|| async {
                    let mut headers = HeaderMap::new();
                    headers.insert("x-ratelimit-remaining", "0".parse().unwrap());
                    headers.insert("retry-after", "31".parse().unwrap());
                    (
                        axum::http::StatusCode::FORBIDDEN,
                        headers,
                        Json(serde_json::json!({ "message": "rate limited" })),
                    )
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), user_hits, seen)
    }

    fn req(tab: ForgeTab) -> ListIssuesRequest {
        ListIssuesRequest {
            owner_repo: "Acme/App".into(),
            tab,
            state: "open".into(),
            assigned_me: false,
            review_requested_me: false,
            labels: vec![],
            search: None,
            sort: super::super::ForgeSort::default(),
            page: 1,
            per_page: 20,
        }
    }

    /// The query string IS the feature: `is:issue` / `is:pr` is what moved the
    /// tab split from the client to the server, and one `repo:` qualifier is
    /// what keeps advanced-search's OR→AND change irrelevant here.
    #[test]
    fn query_names_one_repo_and_the_kind() {
        assert_eq!(
            search_query("acme/app", ForgeTab::Issues, "open", None, &[], None),
            "repo:acme/app is:issue state:open"
        );
        assert_eq!(
            search_query("acme/app", ForgeTab::Prs, "closed", Some("alice"), &[], None),
            "repo:acme/app is:pr state:closed assignee:alice"
        );
        // "all" is the ABSENCE of a state qualifier — `state:all` matches
        // nothing, so passing it through would empty the list.
        assert_eq!(
            search_query("acme/app", ForgeTab::Prs, "all", None, &[], None),
            "repo:acme/app is:pr"
        );
        assert_eq!(
            search_query("acme/app", ForgeTab::Issues, "open", None, &[], None)
                .matches("repo:")
                .count(),
            1
        );
    }

    /// Labels are ANDed as quoted qualifiers — unquoted, `help wanted` would
    /// split into a label named "help" plus a stray search term.
    #[test]
    fn label_filters_are_quoted_qualifiers() {
        assert_eq!(
            search_query(
                "acme/app",
                ForgeTab::Issues,
                "open",
                None,
                &["bug".to_string(), "help wanted".to_string()],
                None
            ),
            "repo:acme/app is:issue state:open label:\"bug\" label:\"help wanted\""
        );
        // A name carrying the two characters that END a quoted string.
        assert_eq!(label_qualifier(r#"say "hi"\ok"#), r#"label:"say \"hi\"\\ok""#);
    }

    /// The box says "search title and description", so it must not double as a
    /// query box: typing `is:closed` searches for those words and does NOT
    /// widen the list, and a leading `-` does not negate a term.
    #[test]
    fn free_text_is_stripped_of_query_syntax() {
        assert_eq!(search_terms("  login   timeout "), "login timeout");
        assert_eq!(search_terms("is:closed -bug \"exact\""), "isclosed bug exact");
        // Nothing but syntax is nothing at all — an empty tail must not leave a
        // trailing space on `q`.
        assert_eq!(search_terms(" : \" "), "");
        assert_eq!(
            search_query("acme/app", ForgeTab::Issues, "open", None, &[], Some(" : ")),
            "repo:acme/app is:issue state:open"
        );
        assert_eq!(
            search_query(
                "acme/app",
                ForgeTab::Issues,
                "open",
                None,
                &[],
                Some("login timeout")
            ),
            "repo:acme/app is:issue state:open in:title,body login timeout"
        );
    }

    /// …and the scope has to be SAID. GitHub's default for free text is title,
    /// body AND comments, so without `in:` a match living only in a comment
    /// joins the list, the count and the page numbers — under a box that
    /// promises "title and description". GitLab's `search` already means
    /// title+description, so this is what makes the two forges agree.
    #[test]
    fn free_text_searches_only_the_title_and_the_body() {
        let q = search_query("acme/app", ForgeTab::Issues, "open", None, &[], Some("boom"));
        assert!(q.contains("in:title,body"), "{q}");
        // The qualifier belongs to the TEXT: with nothing to search it would be
        // a lone qualifier narrowing a query that has no keywords to narrow.
        assert!(
            !search_query("acme/app", ForgeTab::Issues, "open", None, &[], None)
                .contains("in:"),
            "no text, no scope qualifier"
        );
        assert!(
            !search_query("acme/app", ForgeTab::Issues, "open", None, &[], Some(" : "))
                .contains("in:"),
            "text that was all syntax leaves no text either"
        );
    }

    /// Server-side filtering plus a real total: the page number and size go out
    /// verbatim and `total_count` comes back, which is what page numbers need.
    #[tokio::test]
    async fn list_paginates_by_page_number_with_a_total() {
        let (api_base, _, seen) = mock_api().await;
        let auth = auth_for(api_base);

        let issues = list_issues(
            &auth,
            &ListIssuesRequest { page: 2, per_page: 20, ..req(ForgeTab::Issues) },
        )
        .await
        .unwrap();
        assert_eq!(issues.rows.iter().map(|r| r.number).collect::<Vec<_>>(), vec![1, 3]);
        assert!(issues.rows.iter().all(|r| !r.is_pr));
        // Empty label dropped; the colour rides along, hashed and lowercased.
        assert_eq!(
            issues.rows[0].labels,
            vec![ForgeLabel { name: "bug".into(), color: Some("#d73a4a".into()) }]
        );
        assert_eq!(issues.rows[0].author.as_deref(), Some("alice"));
        // Rides along with the list row — the panel's author avatar costs no
        // request of its own.
        assert_eq!(
            issues.rows[0].author_avatar.as_deref(),
            Some("https://avatars.github.test/u/1")
        );
        assert_eq!((issues.page, issues.per_page), (2, 20));
        assert_eq!(issues.total_count, Some(57));
        // Well under the cap, so nothing is out of reach and the footer builds
        // its page numbers from the total itself.
        assert_eq!(issues.reachable_count, None);
        assert!(issues.has_next, "40 of 57 shown");
        assert!(!issues.incomplete);
        assert_eq!(issues.trustworthy_count(), Some(57), "a badge may show this");

        {
            let sent = seen.read().unwrap();
            assert_eq!(sent.q, "repo:acme/app is:issue state:open");
            assert_eq!((sent.page.as_str(), sent.per_page.as_str()), ("2", "20"));
            assert_eq!(sent.advanced_search, "true");
            // The default order, and the one github.com's own list opens on.
            assert_eq!((sent.sort.as_str(), sent.order.as_str()), ("created", "desc"));
        }
        // The comment count rides along on the same payload.
        assert_eq!(issues.rows[0].comments, 1);

        // Last page: 57 matches, 20 per page → page 3 ends the list.
        let last = list_issues(
            &auth,
            &ListIssuesRequest { page: 3, per_page: 20, ..req(ForgeTab::Issues) },
        )
        .await
        .unwrap();
        assert!(!last.has_next);
    }

    /// Out-of-range paging never reaches the API: `per_page=0` is a 422 there
    /// and `page=0` means different things at the two forges.
    #[tokio::test]
    async fn paging_is_clamped_before_it_is_sent() {
        let (api_base, _, seen) = mock_api().await;
        let auth = auth_for(api_base);

        let list = list_issues(
            &auth,
            &ListIssuesRequest { page: 0, per_page: 9_999, ..req(ForgeTab::Issues) },
        )
        .await
        .unwrap();
        assert_eq!((list.page, list.per_page), (1, 100));
        let sent = seen.read().unwrap();
        assert_eq!((sent.page.as_str(), sent.per_page.as_str()), ("1", "100"));
    }

    /// A pull request's four display states all come off ONE payload: `draft`
    /// on the hit, and `merged_at` inside `pull_request` — GitHub reports a
    /// merged pull request as plain `closed`, so without that timestamp the
    /// merged and the abandoned ones would look identical.
    #[tokio::test]
    async fn pull_request_rows_carry_draft_and_merged() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(api_base);

        let prs = list_issues(&auth, &req(ForgeTab::Prs)).await.unwrap();
        let by_number = |n: i64| prs.rows.iter().find(|r| r.number == n).expect("row");
        assert!(prs.rows.iter().all(|r| r.is_pr));
        assert_eq!((by_number(2).state.as_str(), by_number(2).draft), ("open", false));
        assert_eq!((by_number(4).state.as_str(), by_number(4).draft), ("open", true));
        assert_eq!((by_number(6).state.as_str(), by_number(6).draft), ("merged", false));
        assert_eq!((by_number(8).state.as_str(), by_number(8).draft), ("closed", false));

        // `draft` on an ISSUE hit is meaningless; it must never leak through.
        let issues = list_issues(&auth, &req(ForgeTab::Issues)).await.unwrap();
        assert!(issues.rows.iter().all(|r| !r.draft));
    }

    /// Search only paginates the first [`SEARCH_RESULT_CAP`] results — past
    /// that the API errors, so "next" must stop rather than offer a button
    /// into a failure. A timed-out query is reported, not hidden.
    #[tokio::test]
    async fn paging_stops_at_the_search_cap_and_reports_partial_results() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(format!("{api_base}/huge"));

        let mid = list_issues(
            &auth,
            &ListIssuesRequest { page: 9, per_page: 100, ..req(ForgeTab::Issues) },
        )
        .await
        .unwrap();
        assert_eq!(mid.total_count, Some(24_000), "the true count is still told");
        // …and the ceiling is told SEPARATELY, because page numbers are built
        // from it. Without this the footer would offer page 1200 of a
        // 20-per-page list, and clicking it is a 422.
        assert_eq!(mid.reachable_count, Some(SEARCH_RESULT_CAP));
        assert!(mid.has_next, "900 of a reachable 1000");
        assert!(mid.incomplete);
        // An incomplete search counted FEWER items than match, so the number is
        // not one a bare badge may show.
        assert_eq!(mid.trustworthy_count(), None);

        // Page 10 × 100 lands exactly on the cap: there is no reachable page 11.
        let at_cap = list_issues(
            &auth,
            &ListIssuesRequest { page: 10, per_page: 100, ..req(ForgeTab::Issues) },
        )
        .await
        .unwrap();
        assert!(!at_cap.has_next);
    }

    /// `assignee=@me` would be a 422 — the login is resolved through `/user`
    /// exactly once and reused from the cache afterwards.
    #[tokio::test]
    async fn assigned_me_resolves_login_once() {
        let (api_base, user_hits, seen) = mock_api().await;
        let auth = auth_for(api_base);
        let request = ListIssuesRequest { assigned_me: true, ..req(ForgeTab::Issues) };

        let first = list_issues(&auth, &request).await.unwrap();
        assert_eq!(first.rows.iter().map(|r| r.number).collect::<Vec<_>>(), vec![9]);
        assert!(seen.read().unwrap().q.contains("assignee:alice"));
        let second = list_issues(&auth, &request).await.unwrap();
        assert_eq!(second.rows.len(), 1);
        assert_eq!(user_hits.load(Ordering::SeqCst), 1, "login cached after first use");
    }

    /// Codeg's own "changes waiting on my review": a `review-requested:`
    /// qualifier with the signed-in login, beside the one `repo:`.
    #[tokio::test]
    async fn review_requested_asks_for_the_signed_in_login() {
        let (api_base, _, seen) = mock_api().await;
        let auth = auth_for(api_base);
        let request = ListIssuesRequest {
            review_requested_me: true,
            ..req(ForgeTab::Prs)
        };
        list_issues(&auth, &request).await.unwrap();
        let q = seen.read().unwrap().q.clone();
        assert!(q.starts_with("repo:acme/app is:pr"), "{q}");
        assert!(q.ends_with(" review-requested:alice"), "{q}");
    }

    /// 403 + exhausted quota is a rate limit (with its retry hint), NOT an
    /// auth failure — the UI shows a cooldown, not "re-enter your token".
    /// Search has its own, much smaller quota, so this path matters more now.
    #[tokio::test]
    async fn exhausted_quota_classifies_as_rate_limit() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(format!("{api_base}/limited"));
        match list_issues(&auth, &req(ForgeTab::Issues)).await {
            Err(ForgeError::RateLimited { retry_after }) => assert_eq!(retry_after, Some(31)),
            other => panic!("expected RateLimited, got {other:?}"),
        }
    }

    /// Each named order reaches the API as its own `sort`+`order` pair. Without
    /// both halves "oldest" and "newest" would be the same request.
    #[tokio::test]
    async fn every_sort_order_reaches_the_api() {
        use super::super::ForgeSort;
        let (api_base, _, seen) = mock_api().await;
        let auth = auth_for(api_base);
        for (sort, field, direction) in [
            (ForgeSort::Newest, "created", "desc"),
            (ForgeSort::Oldest, "created", "asc"),
            (ForgeSort::RecentlyUpdated, "updated", "desc"),
            (ForgeSort::LeastRecentlyUpdated, "updated", "asc"),
        ] {
            list_issues(&auth, &ListIssuesRequest { sort, ..req(ForgeTab::Issues) })
                .await
                .unwrap();
            let sent = seen.read().unwrap();
            assert_eq!(
                (sent.sort.as_str(), sent.order.as_str()),
                (field, direction),
                "{sort:?}"
            );
        }
    }

    /// Labels and free text both go out on `q`, together with everything else —
    /// the filters compose rather than replacing each other.
    #[tokio::test]
    async fn label_and_text_filters_go_out_together() {
        let (api_base, _, seen) = mock_api().await;
        let auth = auth_for(api_base);
        list_issues(
            &auth,
            &ListIssuesRequest {
                labels: vec!["bug".into(), "help wanted".into()],
                search: Some("login is:open".into()),
                ..req(ForgeTab::Issues)
            },
        )
        .await
        .unwrap();
        assert_eq!(
            seen.read().unwrap().q,
            "repo:acme/app is:issue state:open label:\"bug\" label:\"help wanted\" \
             in:title,body login isopen"
        );
    }

    /// The label vocabulary comes from the repository, on the CORE quota — and
    /// a full page is reported as such, because a filter list that silently
    /// stops at 100 reads as "these are all the labels this repo has".
    #[tokio::test]
    async fn labels_come_from_the_repository_and_admit_truncation() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(api_base.clone());
        let list = list_labels(&auth, "Acme/App").await.expect("labels");
        assert_eq!(
            list.labels,
            vec![
                ForgeLabel { name: "bug".into(), color: Some("#d73a4a".into()) },
                // Unrecognized colour → no colour, NOT a dropped label: the
                // name is what the filter needs, the swatch is decoration.
                ForgeLabel { name: "help wanted".into(), color: None },
            ],
            "empty name dropped"
        );
        assert!(!list.truncated);

        let huge = auth_for(format!("{api_base}/huge"));
        let full = list_labels(&huge, "acme/app").await.expect("labels");
        assert_eq!(full.labels.len(), LABEL_PAGE_SIZE);
        assert!(full.truncated);

        assert!(list_labels(&auth, "no-slash").await.is_err());
    }

    /// The thread comes from the ISSUE comments endpoint — the one that serves
    /// pull requests too — and each entry is normalized on the way out: the
    /// `updated_at` that merely repeats `created_at` is dropped (both are
    /// stamped on creation, so passing it through would mark every comment as
    /// edited) and a non-`http` avatar never reaches an `<img src>`.
    #[tokio::test]
    async fn comments_come_from_the_issue_thread_and_are_normalized() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(api_base);

        let page = list_comments(&auth, "Acme/App", 42, 1, 20).await.expect("comments");
        assert_eq!((page.page, page.per_page), (1, 20));
        let ids: Vec<&str> = page.comments.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["1", "2"]);

        let first = &page.comments[0];
        assert_eq!(first.author.as_deref(), Some("alice"));
        assert_eq!(first.body, "cannot reproduce");
        assert_eq!(
            first.author_avatar.as_deref(),
            Some("https://avatars.github.test/u/1")
        );
        assert_eq!(
            first.html_url.as_deref(),
            Some("https://github.test/acme/app/issues/42#issuecomment-1")
        );
        // Created and "updated" at the same instant: not an edit.
        assert_eq!(first.updated_at, None);

        // A real edit keeps its timestamp…
        assert_eq!(
            page.comments[1].updated_at.as_deref(),
            Some("2026-08-20T09:00:00Z")
        );
        // …and a deleted account leaves no author rather than an empty name.
        assert_eq!(page.comments[1].author, None);
    }

    /// The row's avatar goes through the same gate a comment's does — it lands
    /// in the same `<img src>`, so a `javascript:` URL is dropped rather than
    /// forwarded, and an author GitHub no longer has leaves no picture at all.
    #[test]
    fn a_rows_avatar_is_sanitized_like_a_comments() {
        let row_for = |user: serde_json::Value| {
            let mut raw = hit(1, Kind::Issue);
            raw["user"] = user;
            serde_json::from_value::<RawIssue>(raw).expect("issue").into_row(false)
        };

        let ok = row_for(serde_json::json!({ "login": "alice", "avatar_url": "https://a.test/1" }));
        assert_eq!(ok.author.as_deref(), Some("alice"));
        assert_eq!(ok.author_avatar.as_deref(), Some("https://a.test/1"));

        let hostile =
            row_for(serde_json::json!({ "login": "alice", "avatar_url": "javascript:alert(1)" }));
        assert_eq!(hostile.author.as_deref(), Some("alice"), "the name still stands");
        assert_eq!(hostile.author_avatar, None);

        // A picture GitHub did not send, and an account it no longer has.
        assert_eq!(row_for(serde_json::json!({ "login": "alice" })).author_avatar, None);
        let gone = row_for(serde_json::Value::Null);
        assert_eq!((gone.author, gone.author_avatar), (None, None));
    }

    /// Paging follows the `Link` header, never "the page came back full" —
    /// which would promise an empty next page on every thread whose length is
    /// an exact multiple of the page size.
    #[tokio::test]
    async fn comment_paging_follows_the_link_header() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(api_base);

        let first = list_comments(&auth, "acme/app", 42, 1, 20).await.expect("page 1");
        assert!(first.has_next);

        let second = list_comments(&auth, "acme/app", 42, 2, 20).await.expect("page 2");
        assert!(!second.has_next, "no rel=next on the last page");
        assert_eq!(second.comments.len(), 1);
        // The `javascript:` avatar is refused rather than forwarded into the
        // attribute that would honour it.
        assert_eq!(second.comments[0].author_avatar, None);

        // The header parser reads the RELATION, not the substring: `rel="next"`
        // and nothing else opens the next page.
        let link = |value: &str| {
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert("link", value.parse().unwrap());
            has_next_link(&headers)
        };
        assert!(link("<http://x?page=2>; rel=\"next\""));
        assert!(link("<http://x?page=9>; rel=\"last\", <http://x?page=2>; rel=\"next\""));
        assert!(!link("<http://x?page=1>; rel=\"prev\", <http://x?page=1>; rel=\"first\""));
        // A URL that merely CONTAINS the word must not count as the relation.
        assert!(!link("<http://x?q=rel=\"next\">; rel=\"last\""));
        assert!(!has_next_link(&reqwest::header::HeaderMap::new()));
    }

    /// Coordinates a client made up must not read someone else's thread.
    #[tokio::test]
    async fn a_bad_comment_target_is_rejected() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(api_base);
        assert!(matches!(
            list_comments(&auth, "no-slash", 42, 1, 20).await,
            Err(ForgeError::Invalid(_))
        ));
        assert!(matches!(
            list_comments(&auth, "acme/app", 0, 1, 20).await,
            Err(ForgeError::Invalid(_))
        ));
    }

    /// A repository path the client made up must not become a search that
    /// silently reads a DIFFERENT repository.
    #[tokio::test]
    async fn a_bad_repository_path_is_rejected() {
        let (api_base, _, _) = mock_api().await;
        let auth = auth_for(api_base);
        let hostile = ListIssuesRequest {
            owner_repo: "no-slash".into(),
            ..req(ForgeTab::Issues)
        };
        assert!(matches!(
            list_issues(&auth, &hostile).await,
            Err(ForgeError::Invalid(_))
        ));
    }

    // ── writes and change detail ────────────────────────────────────────────

    /// What the mock recorded: `(method, path, body)` per write, so a test can
    /// assert WHICH endpoint was spoken to rather than infer it from a payload
    /// both would have answered with.
    type Writes = Arc<std::sync::Mutex<Vec<(String, String, serde_json::Value)>>>;

    /// A second mock, covering the write and pull-detail surface. Its own
    /// server rather than more routes on `mock_api`: these tests care about
    /// method and path, which that one records nothing about.
    async fn mock_write_api() -> (String, Writes) {
        use axum::extract::Path;
        use axum::routing::{patch, post, put};
        let writes: Writes = Arc::new(std::sync::Mutex::new(Vec::new()));

        let record = |writes: Writes, method: &'static str, path: String, body: serde_json::Value| {
            writes.lock().unwrap().push((method.to_string(), path, body));
        };

        let w = writes.clone();
        let comments = post(
            move |Path(number): Path<i64>, Json(body): Json<serde_json::Value>| {
                let w = w.clone();
                async move {
                    record(w, "POST", format!("issues/{number}/comments"), body.clone());
                    Json(serde_json::json!({
                        "id": 991,
                        "body": body["body"],
                        "created_at": "2026-08-27T10:00:00Z",
                        "updated_at": "2026-08-27T10:00:00Z",
                        "html_url": "https://github.test/acme/app/issues/42#issuecomment-991",
                        "user": { "login": "alice", "avatar_url": "https://avatars.test/u/1" },
                    }))
                }
            },
        );

        let w = writes.clone();
        let patch_issue = patch(
            move |Path(number): Path<i64>, Json(body): Json<serde_json::Value>| {
                let w = w.clone();
                async move {
                    record(w, "PATCH", format!("issues/{number}"), body.clone());
                    Json(serde_json::json!({
                        "number": number,
                        "title": "Login times out",
                        "state": body["state"],
                        "comments": 2,
                        "html_url": "https://github.test/acme/app/issues/42",
                        "user": { "login": "alice" },
                        "labels": [{ "name": "bug", "color": "d73a4a" }],
                    }))
                }
            },
        );

        let w = writes.clone();
        let patch_pull = patch(
            move |Path(number): Path<i64>, Json(body): Json<serde_json::Value>| {
                let w = w.clone();
                async move {
                    record(w, "PATCH", format!("pulls/{number}"), body.clone());
                    // A pull that got MERGED between the panel drawing and the
                    // button being pressed: GitHub reports `state: "closed"`
                    // and the merge stamp at the TOP level, not under
                    // `pull_request` the way a search hit carries it.
                    Json(serde_json::json!({
                        "number": number,
                        "title": "Fix the timeout",
                        "state": "closed",
                        "merged_at": "2026-08-27T09:00:00Z",
                        "draft": false,
                        "comments": 4,
                        "html_url": "https://github.test/acme/app/pull/7",
                        "user": { "login": "bob" },
                        "labels": [],
                    }))
                }
            },
        );

        let w = writes.clone();
        let new_issue = post(move |Json(body): Json<serde_json::Value>| {
            let w = w.clone();
            async move {
                record(w, "POST", "issues".to_string(), body.clone());
                Json(serde_json::json!({
                    "number": 123,
                    "title": body["title"],
                    "body": body["body"],
                    "state": "open",
                    "comments": 0,
                    "html_url": "https://github.test/acme/app/issues/123",
                    "user": { "login": "alice" },
                    "labels": [{ "name": "bug", "color": "d73a4a" }],
                }))
            }
        });

        let w = writes.clone();
        let merge_pull = put(
            move |Path(number): Path<i64>, Json(body): Json<serde_json::Value>| {
                let w = w.clone();
                async move {
                    record(w, "PUT", format!("pulls/{number}/merge"), body.clone());
                    // What GitHub actually answers with — NOT the pull request,
                    // which is why the row has to be re-read afterwards.
                    Json(serde_json::json!({
                        "sha": "9f1c0de",
                        "merged": true,
                        "message": "Pull Request successfully merged",
                    }))
                }
            },
        );

        // The re-read `merge_change` does. Same path as the PATCH above, which
        // is the point: `RawIssue` reads a pull payload either way.
        let pull_item = patch_pull.get(|Path(number): Path<i64>| async move {
            Json(serde_json::json!({
                "number": number,
                "title": "Fix the timeout",
                "state": "closed",
                "merged_at": "2026-08-27T09:30:00Z",
                "draft": false,
                "comments": 4,
                "html_url": "https://github.test/acme/app/pull/7",
                "user": { "login": "bob" },
                "labels": [],
            }))
        });

        let app = axum::Router::new()
            .route("/repos/acme/app/issues/{number}/comments", comments)
            .route("/repos/acme/app/issues/{number}", patch_issue)
            .route("/repos/acme/app/pulls/{number}", pull_item)
            .route("/repos/acme/app/pulls/{number}/merge", merge_pull)
            .route("/repos/acme/app/issues", new_issue)
            .route(
                "/repos/acme/app",
                get(|| async {
                    Json(serde_json::json!({
                        "allow_merge_commit": true,
                        "allow_squash_merge": false,
                        "allow_rebase_merge": true,
                    }))
                }),
            )
            // An instance old enough to omit the keys entirely. Every one of
            // them defaults to ON, so silence must not read as "forbidden".
            .route("/repos/acme/legacy", get(|| async { Json(serde_json::json!({})) }))
            .route(
                "/repos/acme/blocked/pulls/{number}/merge",
                put(|| async {
                    (
                        axum::http::StatusCode::METHOD_NOT_ALLOWED,
                        "{\"message\":\"Merge commits are not allowed on this repository.\"}",
                    )
                }),
            )
            // Merges fine, then refuses the re-read.
            .route("/repos/acme/halfblind/pulls/{number}/merge", {
                let w = writes.clone();
                put(
                    move |Path(number): Path<i64>, Json(body): Json<serde_json::Value>| {
                        let w = w.clone();
                        async move {
                            record(w, "PUT", format!("pulls/{number}/merge"), body.clone());
                            Json(serde_json::json!({ "sha": "9f1c0de", "merged": true }))
                        }
                    },
                )
            })
            .route(
                "/repos/acme/halfblind/pulls/{number}",
                get(|| async { axum::http::StatusCode::INTERNAL_SERVER_ERROR }),
            )
            .route(
                "/detail/repos/acme/app/pulls/7",
                get(|| async {
                    Json(serde_json::json!({
                        "number": 7,
                        "state": "open",
                        "draft": true,
                        "merged": false,
                        "mergeable": serde_json::Value::Null,
                        "mergeable_state": "unknown",
                        "additions": 120,
                        "deletions": 8,
                        "changed_files": 3,
                        "commits": 2,
                        "head": {
                            "ref": "fix/timeout",
                            "sha": "abc123",
                            // A FORK — canonical casing, which `same_repo` has
                            // to see through before deciding it is foreign.
                            "repo": { "full_name": "contributor/App" },
                        },
                        "base": { "ref": "main", "sha": "def456",
                                  "repo": { "full_name": "Acme/App" } },
                    }))
                }),
            )
            .route(
                "/detail/repos/acme/app/commits/abc123/check-runs",
                get(|| async {
                    Json(serde_json::json!({ "check_runs": [
                        { "id": 1, "name": "build", "status": "completed",
                          "conclusion": "success", "html_url": "https://ci.test/1",
                          "output": { "title": "12 tests passed" } },
                        // Not started: `conclusion` is null and must NOT read
                        // as "no verdict" — that would grey out every queued run.
                        { "id": 2, "name": "e2e", "status": "queued",
                          "conclusion": serde_json::Value::Null,
                          "html_url": "javascript:alert(1)" },
                        // Skipped is not a pass.
                        { "id": 3, "name": "deploy", "status": "completed",
                          "conclusion": "skipped" },
                        { "id": 4, "name": "lint", "status": "completed",
                          "conclusion": "action_required" },
                    ] }))
                }),
            )
            .route(
                "/detail/repos/acme/app/commits/abc123/status",
                get(|| async {
                    Json(serde_json::json!({ "statuses": [
                        { "id": 9, "context": "codecov", "state": "error",
                          "description": "coverage fell", "target_url": "https://cov.test/9" },
                        // The SAME name an Action already reported under: one
                        // check, not two that could disagree.
                        { "id": 10, "context": "build", "state": "success" },
                    ] }))
                }),
            )
            .route(
                "/detail/repos/acme/app/pulls/7/files",
                get(|| async {
                    Json(serde_json::json!([
                        { "filename": "src/a.rs", "status": "modified",
                          "additions": 10, "deletions": 2, "patch": "@@ -1 +1 @@" },
                        { "filename": "src/new.rs", "previous_filename": "src/old.rs",
                          "status": "renamed", "additions": 0, "deletions": 0,
                          "patch": "@@ -1 +1 @@" },
                        // No patch and nothing counted on either side: binary.
                        { "filename": "logo.png", "status": "added",
                          "additions": 0, "deletions": 0 },
                        { "filename": "gone.rs", "status": "removed",
                          "additions": 0, "deletions": 40, "patch": "@@ -1,40 +0,0 @@" },
                        // Counted on both sides but no patch: a TEXT file whose
                        // diff GitHub withheld for its size. Not binary, and
                        // nothing to open onto either.
                        { "filename": "pnpm-lock.yaml", "status": "modified",
                          "additions": 4000, "deletions": 3000 },
                    ]))
                }),
            )
            // "Commit statuses: read" WITHOUT "Checks: read" — two separate
            // fine-grained permissions, so half the answer arrives and the
            // other half is a 403. The empty status list must not be served as
            // a complete "nothing ran".
            .route(
                "/half/repos/acme/app/pulls/7",
                get(|| async {
                    Json(serde_json::json!({
                        "number": 7, "state": "open",
                        "head": { "ref": "x", "sha": "abc123" },
                        "base": { "ref": "main" },
                    }))
                }),
            )
            .route(
                "/half/repos/acme/app/commits/abc123/check-runs",
                get(|| async { axum::http::StatusCode::FORBIDDEN }),
            )
            .route(
                "/half/repos/acme/app/commits/abc123/status",
                get(|| async { Json(serde_json::json!({ "statuses": [] })) }),
            )
            // A token without `checks:read`: the pull still lists, the CI
            // section must say it could not look rather than "no checks".
            .route(
                "/blind/repos/acme/app/pulls/7",
                get(|| async {
                    Json(serde_json::json!({
                        "number": 7, "state": "open",
                        "head": { "ref": "x", "sha": "abc123" },
                        "base": { "ref": "main" },
                    }))
                }),
            )
            .route(
                "/blind/repos/acme/app/commits/abc123/check-runs",
                get(|| async { axum::http::StatusCode::FORBIDDEN }),
            )
            .route(
                "/blind/repos/acme/app/commits/abc123/status",
                get(|| async { axum::http::StatusCode::FORBIDDEN }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), writes)
    }

    /// The reported bug, from the client's side: a self-hosted GitLab that
    /// codeg had classified as a GitHub Enterprise gets asked for `/api/v3`,
    /// and GitLab replies 410 saying exactly what it is.
    ///
    /// That must not surface as "forge API error 410: {...}" — the raw dump the
    /// issue reporter saw. It is an identification, so it becomes
    /// [`ForgeError::WrongForge`] AND is written to the detection cache, which
    /// is what makes the caller's retry go to the GitLab client instead.
    #[tokio::test]
    async fn a_gitlab_answering_a_v3_request_identifies_itself() {
        use axum::routing::get;
        // `/search/issues` is where this client's list comes from — see the
        // module header. The path only has to be the one actually requested;
        // what is under test is how the ANSWER is classified.
        let app = axum::Router::new().route(
            "/search/issues",
            get(|| async {
                (
                    axum::http::StatusCode::GONE,
                    "{\"error\":\"API V3 is no longer supported. Use API V4 instead.\"}",
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let auth = auth_for(format!("http://{addr}"));
        let err = list_issues(&auth, &req(ForgeTab::Issues))
            .await
            .expect_err("410 must not be a success");
        match err {
            ForgeError::WrongForge { detected, host } => {
                assert_eq!(detected, ForgeProvider::GitLab);
                assert_eq!(host, "127.0.0.1");
            }
            other => panic!("expected WrongForge, got {other:?}"),
        }
        // Corrected BEFORE the error was returned, so the caller's retry cannot
        // land on the same wrong client.
        assert_eq!(
            super::super::auth::recall_forge("127.0.0.1"),
            Some(ForgeProvider::GitLab)
        );
        super::super::auth::forget_forge("127.0.0.1");
    }

    /// A 410 that is NOT GitLab identifying itself stays an ordinary API error.
    /// The body is the whole discriminator, so a bare status must not be enough
    /// to re-classify a host.
    ///
    /// Addressed as `localhost` rather than `127.0.0.1` on purpose: the
    /// detection cache is keyed by host and process-wide, so sharing a key with
    /// the test above would make the two race.
    #[tokio::test]
    async fn an_unrelated_410_is_still_an_api_error() {
        use axum::routing::get;
        let app = axum::Router::new().route(
            "/search/issues",
            get(|| async { (axum::http::StatusCode::GONE, "{\"message\":\"Issues are disabled\"}") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let auth = auth_for(format!("http://localhost:{port}"));
        let err = list_issues(&auth, &req(ForgeTab::Issues)).await.expect_err("410");
        assert!(matches!(err, ForgeError::Api { status: 410, .. }), "got {err:?}");
        assert_eq!(super::super::auth::recall_forge("localhost"), None);
    }

    /// The composer gets the STORED comment back — id, author and permalink —
    /// not the text it sent. Those are what the thread keys, de-duplicates and
    /// links by, and an echo of the draft has none of them.
    #[tokio::test]
    async fn a_posted_comment_comes_back_as_the_forge_stored_it() {
        let (api_base, writes) = mock_write_api().await;
        let auth = auth_for(api_base);
        let comment = create_comment(&auth, "Acme/App", 42, "looks fixed")
            .await
            .expect("comment");
        assert_eq!(comment.id, "991");
        assert_eq!(comment.author.as_deref(), Some("alice"));
        assert_eq!(comment.body, "looks fixed");
        // Stamped on creation, so NOT an edit — the same rule the reader
        // applies, which is what keeps "edited" off a comment just written.
        assert_eq!(comment.updated_at, None);
        assert!(comment.html_url.is_some());
        let sent = writes.lock().unwrap().clone();
        // The ISSUE comments collection for both kinds — `/pulls/{n}/comments`
        // is review comments on a diff line and would 422 without a position.
        assert_eq!(sent[0].1, "issues/42/comments");

        assert!(create_comment(&auth, "not-a-repo", 42, "x").await.is_err());
        assert!(create_comment(&auth, "acme/app", 0, "x").await.is_err());
    }

    /// An issue and a pull request are edited through DIFFERENT endpoints, and
    /// the pull one is what carries the top-level `merged_at` — the only field
    /// that tells a merged change from a closed one.
    #[tokio::test]
    async fn a_state_change_uses_the_collection_the_item_belongs_to() {
        let (api_base, writes) = mock_write_api().await;
        let auth = auth_for(api_base);

        let issue = set_item_state(
            &auth,
            "Acme/App",
            ForgeItemKind::Issue,
            42,
            ForgeStateAction::Close,
        )
        .await
        .expect("close issue");
        assert!(!issue.is_pr);
        assert_eq!(issue.state, "closed");
        assert_eq!(issue.labels.first().map(|l| l.name.as_str()), Some("bug"));

        let pull = set_item_state(
            &auth,
            "Acme/App",
            ForgeItemKind::Change,
            7,
            ForgeStateAction::Close,
        )
        .await
        .expect("close pull");
        assert!(pull.is_pr, "the KIND decides this, not a payload key");
        // It was merged in the browser a moment ago. Adopting a local "closed"
        // would have painted a merged pull request with the closed glyph.
        assert_eq!(pull.state, "merged");

        let sent = writes.lock().unwrap().clone();
        assert_eq!(sent[0].1, "issues/42");
        assert_eq!(sent[0].2["state"], "closed");
        assert_eq!(sent[1].1, "pulls/7");
        assert_eq!(sent[1].0, "PATCH", "GitHub edits with PATCH, not PUT");

        assert!(set_item_state(&auth, "acme/app", ForgeItemKind::Issue, 0, ForgeStateAction::Reopen)
            .await
            .is_err());
    }

    /// The menu is what the REPOSITORY permits. A method it has turned off
    /// answers 405 at merge time, so offering it would be offering a button
    /// that can only fail.
    #[tokio::test]
    async fn merge_options_drop_what_the_repository_forbids() {
        let (api_base, _writes) = mock_write_api().await;
        let auth = auth_for(api_base);

        let options = merge_options(&auth, "Acme/App").await.expect("options");
        assert_eq!(
            options.methods,
            vec![ForgeMergeMethod::Merge, ForgeMergeMethod::Rebase],
            "squash is off on this repository"
        );
        // The first one still permitted, not a hard-coded Merge.
        assert_eq!(options.default_method, ForgeMergeMethod::Merge);
        // Not a question on GitHub: `merge` writes a merge commit, always.
        assert_eq!(options.merge_strategy, ForgeMergeStrategy::MergeCommit);

        // Silence is PERMISSION here: all three default to on, and an instance
        // that omits the keys permits them all. Reading absent as "forbidden"
        // would leave an empty menu on a repository that merges fine.
        let legacy = merge_options(&auth, "acme/legacy").await.expect("legacy");
        assert_eq!(
            legacy.methods,
            vec![
                ForgeMergeMethod::Merge,
                ForgeMergeMethod::Squash,
                ForgeMergeMethod::Rebase
            ]
        );

        assert!(merge_options(&auth, "not-a-repo").await.is_err());
    }

    /// Merging sends the method the caller picked, and the row comes from a
    /// RE-READ: GitHub's merge response carries `{sha, merged, message}` and no
    /// pull request at all, so there is nothing in it to build a row from.
    #[tokio::test]
    async fn a_merge_sends_the_method_and_re_reads_the_row() {
        let (api_base, writes) = mock_write_api().await;
        let auth = auth_for(api_base);

        let row = merge_change(&auth, "Acme/App", 7, ForgeMergeMethod::Squash, Some("abc123"))
            .await
            .expect("merge")
            .expect("a row came back");
        assert!(row.is_pr);
        // The whole reason for the second request: GitHub has no merged STATE,
        // and the re-read's top-level `merged_at` is what turns `closed` into
        // `merged`. A local guess would paint this one abandoned.
        assert_eq!(row.state, "merged");
        assert_eq!(row.number, 7);

        let sent = writes.lock().unwrap().clone();
        assert_eq!(sent.len(), 1, "only the merge is a write");
        assert_eq!(sent[0].0, "PUT", "GitHub merges with PUT, not PATCH");
        assert_eq!(sent[0].1, "pulls/7/merge");
        assert_eq!(sent[0].2["merge_method"], "squash");
        // The commit the caller was LOOKING at. Without it GitHub merges
        // whatever the branch points at now, which after a push is code the
        // reviewer never saw.
        assert_eq!(sent[0].2["sha"], "abc123");

        // No head to name: the guard is dropped rather than sent as a null,
        // which GitHub would reject outright.
        merge_change(&auth, "acme/app", 7, ForgeMergeMethod::Merge, None)
            .await
            .expect("merge without a head");
        let sent = writes.lock().unwrap().clone();
        assert!(sent[1].2.get("sha").is_none(), "absent, not null");

        assert!(
            merge_change(&auth, "acme/app", 0, ForgeMergeMethod::Merge, None)
                .await
                .is_err()
        );
        assert!(
            merge_change(&auth, "not-a-repo", 7, ForgeMergeMethod::Merge, None)
                .await
                .is_err()
        );
    }

    /// The merge landed and the row could not be read back. That is NOT a
    /// failure: the change is on the base branch, and reporting an error would
    /// invite somebody to run an irreversible operation a second time.
    #[tokio::test]
    async fn a_merge_whose_re_read_fails_is_still_a_merge() {
        let (api_base, writes) = mock_write_api().await;
        let auth = auth_for(api_base);
        // `acme/halfblind` serves the merge and then 500s the re-read.
        let row = merge_change(&auth, "acme/halfblind", 7, ForgeMergeMethod::Merge, None)
            .await
            .expect("the merge itself succeeded");
        assert!(row.is_none(), "no row, but no error either");

        let sent = writes.lock().unwrap().clone();
        assert_eq!(sent.len(), 1, "the merge was still sent exactly once");
    }

    /// A refusal keeps GitHub's own sentence. "Merge commits are not allowed on
    /// this repository" is a fact only the forge knows, and a generic "merge
    /// failed" would send someone looking for a conflict instead of a setting.
    #[tokio::test]
    async fn a_refused_merge_carries_the_forges_reason() {
        let (api_base, _writes) = mock_write_api().await;
        let auth = auth_for(api_base);
        let error = merge_change(&auth, "acme/blocked", 7, ForgeMergeMethod::Merge, None)
            .await
            .expect_err("405");
        match error {
            ForgeError::Api { status, message } => {
                assert_eq!(status, 405);
                assert!(
                    message.contains("Merge commits are not allowed"),
                    "the forge's own words survive: {message}"
                );
            }
            other => panic!("expected an API refusal, got {other:?}"),
        }
    }

    /// A new issue is created from the forge's ANSWER, not from the draft: the
    /// number, the URL and the labels that actually stuck only exist once it
    /// has been written.
    #[tokio::test]
    async fn a_new_issue_is_posted_and_comes_back_as_a_row() {
        let (api_base, writes) = mock_write_api().await;
        let auth = auth_for(api_base);
        let row = create_issue(
            &auth,
            "Acme/App",
            &ResolvedNewIssue {
                title: "Login times out".into(),
                body: Some("steps".into()),
                labels: vec!["bug".into()],
            },
        )
        .await
        .expect("issue");
        assert_eq!((row.number, row.is_pr, row.state.as_str()), (123, false, "open"));
        assert_eq!(row.title, "Login times out");
        let sent = writes.lock().unwrap().clone();
        assert_eq!(sent[0].2["title"], "Login times out");
        assert_eq!(sent[0].2["body"], "steps");
        // A JSON ARRAY on GitHub — GitLab wants a comma-joined string, and
        // sending one to the other applies no labels at all.
        assert_eq!(sent[0].2["labels"], serde_json::json!(["bug"]));

        // Omitted rather than sent empty: GitHub stores `""` as a body and the
        // issue then renders an empty description block.
        let (api_base, writes) = mock_write_api().await;
        let auth = auth_for(api_base);
        create_issue(
            &auth,
            "acme/app",
            &ResolvedNewIssue { title: "t".into(), body: None, labels: vec![] },
        )
        .await
        .expect("issue");
        let sent = writes.lock().unwrap().clone();
        assert!(sent[0].2.get("body").is_none());
        assert!(sent[0].2.get("labels").is_none());
    }

    /// Branches, size and CI in one call — and the two check collections
    /// merged, because a repository genuinely uses one or the other and reading
    /// only `check-runs` shows "no checks" over a red external build.
    #[tokio::test]
    async fn a_pull_detail_carries_its_branches_and_both_check_collections() {
        let (api_base, _) = mock_write_api().await;
        let auth = auth_for(format!("{api_base}/detail"));
        let detail = change_detail(&auth, "Acme/App", 7).await.expect("detail");

        assert_eq!((detail.base_ref.as_str(), detail.head_ref.as_str()), ("main", "fix/timeout"));
        // The fork is named; a same-repository head would be `None` and draw
        // no second coordinate at all.
        assert_eq!(detail.head_repo.as_deref(), Some("contributor/App"));
        assert_eq!(detail.head_sha.as_deref(), Some("abc123"));
        assert!(detail.draft);
        assert_eq!(
            (detail.additions, detail.deletions, detail.changed_files, detail.commits),
            (Some(120), Some(8), Some(3), Some(2))
        );
        // Null, not false: GitHub computes this asynchronously, and "cannot be
        // merged" would send someone hunting a conflict that may not exist.
        assert_eq!(detail.mergeable, None);

        assert!(detail.checks.available);
        let by_name = |name: &str| {
            detail
                .checks
                .checks
                .iter()
                .find(|c| c.name == name)
                .unwrap_or_else(|| panic!("check {name}"))
                .state
        };
        assert_eq!(by_name("build"), ForgeCheckState::Success);
        assert_eq!(by_name("e2e"), ForgeCheckState::Queued);
        assert_eq!(by_name("deploy"), ForgeCheckState::Neutral, "skipped is not a pass");
        assert_eq!(by_name("lint"), ForgeCheckState::Failure);
        assert_eq!(by_name("codecov"), ForgeCheckState::Failure, "`error` is a failure");
        // One `build`, not two: the Action and the commit status report the
        // same name and would otherwise appear as checks that can disagree.
        assert_eq!(detail.checks.checks.iter().filter(|c| c.name == "build").count(), 1);
        // A URL the instance made up does not reach an `href`.
        assert_eq!(
            detail.checks.checks.iter().find(|c| c.name == "e2e").unwrap().url,
            None
        );
    }

    /// A token that cannot read checks still reads the pull request. The
    /// section says it could not look — which is not the same claim as "there
    /// are no checks", and is why the panel can tell them apart.
    #[tokio::test]
    async fn checks_it_cannot_read_are_unavailable_rather_than_empty() {
        let (api_base, _) = mock_write_api().await;
        let auth = auth_for(format!("{api_base}/blind"));
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        assert!(!detail.checks.available);
        assert!(detail.checks.checks.is_empty());
        // Nothing to qualify: there is no partial answer, only no answer.
        assert!(!detail.checks.partial);
        // The rest of the panel is unharmed.
        assert_eq!(detail.base_ref, "main");
    }

    /// Half an answer is its own outcome. GitHub gates check runs and commit
    /// statuses behind two DIFFERENT fine-grained permissions, so a token with
    /// only one of them gets a 403 from one endpoint and an honest empty list
    /// from the other — and "no checks ran" over a red Actions run is exactly
    /// the claim `available` exists to prevent.
    #[tokio::test]
    async fn one_readable_check_collection_is_a_partial_answer() {
        let (api_base, _) = mock_write_api().await;
        let auth = auth_for(format!("{api_base}/half"));
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        assert!(detail.checks.available, "one collection did answer");
        assert!(
            detail.checks.partial,
            "the other was refused — this list may be missing checks"
        );
        assert!(detail.checks.checks.is_empty());
    }

    /// Both collections readable: a complete answer, whether or not it is empty.
    #[tokio::test]
    async fn two_readable_check_collections_are_a_complete_answer() {
        let (api_base, _) = mock_write_api().await;
        let auth = auth_for(format!("{api_base}/detail"));
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        assert!(detail.checks.available && !detail.checks.partial);
    }

    #[tokio::test]
    async fn superseded_actions_check_suites_are_dropped_without_collapsing_other_workflows() {
        use axum::{routing::get, Json};

        let app = axum::Router::new()
            .route(
                "/complete/repos/acme/app/commits/abc123/check-runs",
                get(|| async {
                    Json(serde_json::json!({
                        "total_count": 9,
                        "check_runs": [
                            { "id": 101, "name": "Frontend checks (Linux)", "status": "completed",
                              "conclusion": "skipped",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5001 } },
                            { "id": 102, "name": "Rust matrix", "status": "completed",
                              "conclusion": "skipped",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5001 } },
                            { "id": 103, "name": "Rust checks (Linux)", "status": "completed",
                              "conclusion": "skipped",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5001 } },
                            { "id": 201, "name": "Frontend checks (Linux)", "status": "completed",
                              "conclusion": "success",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5002 } },
                            { "id": 202, "name": "Rust matrix (ubuntu-22.04, desktop)", "status": "completed",
                              "conclusion": "success",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5002 } },
                            { "id": 203, "name": "Rust checks (Linux)", "status": "completed",
                              "conclusion": "success",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5002 } },
                            { "id": 301, "name": "Rust checks (Linux)", "status": "completed",
                              "conclusion": "failure",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5003 } },
                            { "id": 401, "name": "Rust checks (Linux)", "status": "completed",
                              "conclusion": "failure",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5004 } },
                            { "id": 501, "name": "Frontend checks (Linux)", "status": "completed",
                              "conclusion": "failure",
                              "app": { "slug": "external-ci" },
                              "check_suite": { "id": 9001 } },
                        ]
                    }))
                }),
            )
            .route(
                "/complete/repos/acme/app/actions/runs",
                get(|| async {
                    Json(serde_json::json!({
                        "workflow_runs": [
                            { "id": 1001, "workflow_id": 111, "check_suite_id": 5001,
                              "event": "pull_request", "status": "completed", "conclusion": "skipped",
                              "head_branch": "fork/fix", "head_repository": { "full_name": "acme/app" },
                              "pull_requests": [{ "number": 56 }] },
                            { "id": 1002, "workflow_id": 111, "check_suite_id": 5002,
                              "event": "pull_request", "status": "completed", "conclusion": "success",
                              "head_branch": "fork/fix", "head_repository": { "full_name": "acme/app" },
                              "pull_requests": [{ "number": 56 }] },
                            { "id": 1003, "workflow_id": 222, "check_suite_id": 5003,
                              "event": "workflow_dispatch", "status": "completed", "conclusion": "failure",
                              "head_branch": "fork/fix", "head_repository": { "full_name": "acme/app" } },
                            { "id": 1004, "workflow_id": 111, "check_suite_id": 5004,
                              "event": "push", "status": "completed", "conclusion": "failure",
                              "head_branch": "fork/fix", "head_repository": { "full_name": "acme/app" } },
                        ]
                    }))
                }),
            )
            .route(
                "/complete/repos/acme/app/commits/abc123/status",
                get(|| async { Json(serde_json::json!({ "statuses": [] })) }),
            )
            .route(
                "/forbidden/repos/acme/app/commits/abc123/check-runs",
                get(|| async {
                    Json(serde_json::json!({
                        "total_count": 2,
                        "check_runs": [
                            { "id": 101, "name": "ci", "status": "completed", "conclusion": "skipped",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5001 } },
                            { "id": 201, "name": "ci", "status": "completed", "conclusion": "success",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5002 } },
                        ]
                    }))
                }),
            )
            .route(
                "/forbidden/repos/acme/app/actions/runs",
                get(|| async { axum::http::StatusCode::FORBIDDEN }),
            )
            .route(
                "/forbidden/repos/acme/app/commits/abc123/status",
                get(|| async { Json(serde_json::json!({ "statuses": [] })) }),
            )
            .route(
                "/paged/repos/acme/app/commits/abc123/check-runs",
                get(|| async {
                    Json(serde_json::json!({
                        "total_count": 5,
                        "check_runs": [
                            { "id": 101, "name": "ci", "status": "completed", "conclusion": "skipped",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5001 } },
                            { "id": 201, "name": "ci", "status": "completed", "conclusion": "success",
                              "app": { "slug": "github-actions" },
                              "check_suite": { "id": 5002 } },
                        ]
                    }))
                }),
            )
            .route(
                "/paged/repos/acme/app/actions/runs",
                get(|| async {
                    Json(serde_json::json!({
                        "workflow_runs": [
                            { "id": 1001, "workflow_id": 111, "check_suite_id": 5001,
                              "event": "pull_request", "status": "completed", "conclusion": "skipped",
                              "head_branch": "fork/fix", "head_repository": { "full_name": "acme/app" },
                              "pull_requests": [{ "number": 56 }] },
                            { "id": 1002, "workflow_id": 111, "check_suite_id": 5002,
                              "event": "pull_request", "status": "completed", "conclusion": "success",
                              "head_branch": "fork/fix", "head_repository": { "full_name": "acme/app" },
                              "pull_requests": [{ "number": 56 }] },
                        ]
                    }))
                }),
            )
            .route(
                "/paged/repos/acme/app/commits/abc123/status",
                get(|| async { Json(serde_json::json!({ "statuses": [] })) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let api_base = format!("http://{addr}");

        let checks =
            head_checks(&auth_for(format!("{api_base}/complete")), "acme/app", "abc123").await;
        assert!(checks.available);
        assert!(
            !checks.partial,
            "dropping superseded workflow suites must not mark a complete page as partial"
        );
        let actual: Vec<(&str, &str, ForgeCheckState)> = checks
            .checks
            .iter()
            .map(|c| (c.id.as_str(), c.name.as_str(), c.state))
            .collect();
        assert_eq!(
            actual,
            vec![
                ("run-201", "Frontend checks (Linux)", ForgeCheckState::Success),
                (
                    "run-202",
                    "Rust matrix (ubuntu-22.04, desktop)",
                    ForgeCheckState::Success
                ),
                ("run-203", "Rust checks (Linux)", ForgeCheckState::Success),
                ("run-301", "Rust checks (Linux)", ForgeCheckState::Failure),
                ("run-401", "Rust checks (Linux)", ForgeCheckState::Failure),
                ("run-501", "Frontend checks (Linux)", ForgeCheckState::Failure),
            ]
        );

        let forbidden =
            head_checks(&auth_for(format!("{api_base}/forbidden")), "acme/app", "abc123").await;
        assert!(forbidden.available && !forbidden.partial);
        let forbidden_ids: Vec<&str> = forbidden.checks.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(forbidden_ids, vec!["run-101", "run-201"]);

        let paged = head_checks(&auth_for(format!("{api_base}/paged")), "acme/app", "abc123").await;
        assert!(paged.available && paged.partial);
        assert_eq!(paged.checks.len(), 1);
        assert_eq!(paged.checks[0].id, "run-201");
    }

    #[test]
    fn find_superseded_actions_suites_respects_skipped_unseen_and_conflicts() {
        let page: RawActionsRunPage = serde_json::from_value(serde_json::json!({
            "workflow_runs": [
                // Newer all-skipped run must not hide an older failure.
                { "id": 100, "workflow_id": 111, "check_suite_id": 5001,
                  "event": "pull_request", "status": "completed", "conclusion": "failure",
                  "head_branch": "fix", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 1 }] },
                { "id": 200, "workflow_id": 111, "check_suite_id": 5002,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "fix", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 1 }] },
                // Newer run whose check suite is absent from present_suite_ids is ignored.
                { "id": 300, "workflow_id": 111, "check_suite_id": 5009,
                  "event": "pull_request", "status": "completed", "conclusion": "success",
                  "head_branch": "fix", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 1 }] },
                // Two skipped runs in the same group (case-insensitive repo match) keep the newer run.
                { "id": 10, "workflow_id": 222, "check_suite_id": 6001,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "fix", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 2 }] },
                { "id": 20, "workflow_id": 222, "check_suite_id": 6002,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "fix", "head_repository": { "full_name": "Acme/App" },
                  "pull_requests": [{ "number": 2 }] },
                // Different head_branch or head_repository stay separate.
                { "id": 10, "workflow_id": 333, "check_suite_id": 7001,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "a", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 3 }] },
                { "id": 20, "workflow_id": 333, "check_suite_id": 7002,
                  "event": "pull_request", "status": "completed", "conclusion": "success",
                  "head_branch": "b", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 3 }] },
                { "id": 30, "workflow_id": 333, "check_suite_id": 7003,
                  "event": "pull_request", "status": "completed", "conclusion": "success",
                  "head_branch": "a", "head_repository": { "full_name": "fork/app" },
                  "pull_requests": [{ "number": 3 }] },
                // Conflicting workflow_id for the same check_suite_id fails closed.
                { "id": 10, "workflow_id": 444, "check_suite_id": 8001,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "c", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 4 }] },
                { "id": 11, "workflow_id": 445, "check_suite_id": 8001,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "c", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 4 }] },
                { "id": 20, "workflow_id": 444, "check_suite_id": 8002,
                  "event": "pull_request", "status": "completed", "conclusion": "success",
                  "head_branch": "c", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 4 }] },
                // Distinct PR numbers sharing one head branch stay separate.
                { "id": 10, "workflow_id": 555, "check_suite_id": 9001,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "shared", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 10 }] },
                { "id": 20, "workflow_id": 555, "check_suite_id": 9002,
                  "event": "pull_request", "status": "completed", "conclusion": "success",
                  "head_branch": "shared", "head_repository": { "full_name": "acme/app" },
                  "pull_requests": [{ "number": 11 }] },
                // `pull_request*` runs missing pull_requests (e.g. fork PRs) fail closed.
                { "id": 10, "workflow_id": 666, "check_suite_id": 9101,
                  "event": "pull_request", "status": "completed", "conclusion": "skipped",
                  "head_branch": "fork-shared", "head_repository": { "full_name": "fork/app" },
                  "pull_requests": [] },
                { "id": 20, "workflow_id": 666, "check_suite_id": 9102,
                  "event": "pull_request", "status": "completed", "conclusion": "success",
                  "head_branch": "fork-shared", "head_repository": { "full_name": "fork/app" },
                  "pull_requests": [] },
                // `workflow_dispatch` runs may carry different inputs (e.g. agent=codex vs claude).
                { "id": 10, "workflow_id": 777, "check_suite_id": 9201,
                  "event": "workflow_dispatch", "status": "completed", "conclusion": "failure",
                  "head_branch": "main", "head_repository": { "full_name": "acme/app" } },
                { "id": 20, "workflow_id": 777, "check_suite_id": 9202,
                  "event": "workflow_dispatch", "status": "completed", "conclusion": "success",
                  "head_branch": "main", "head_repository": { "full_name": "acme/app" } },
            ]
        }))
        .unwrap();
        let present = HashSet::from([
            5001, 5002, 6001, 6002, 7001, 7002, 7003, 8001, 8002, 9001, 9002, 9101, 9102, 9201,
            9202,
        ]);
        let superseded = find_superseded_actions_suites(&page.workflow_runs, &present);
        assert_eq!(superseded, HashSet::from([5002, 6001]));
    }

    /// The file list is what "what does this touch" is read off, so a rename
    /// keeps both paths and a binary reports no line counts rather than zeroes
    /// that read as "changed nothing".
    #[tokio::test]
    async fn changed_files_carry_their_status_and_flag_binaries() {
        let (api_base, _) = mock_write_api().await;
        let auth = auth_for(format!("{api_base}/detail"));
        let page = list_change_files(&auth, "Acme/App", 7, 1, 50)
            .await
            .expect("files");
        assert_eq!(page.files.len(), 5);
        assert_eq!(page.files[0].status, ForgeFileStatus::Modified);
        assert_eq!((page.files[0].additions, page.files[0].deletions), (Some(10), Some(2)));
        // The diff rides along with the page and is kept, which is what a file
        // row opens onto.
        assert_eq!(page.files[0].patch.as_deref(), Some("@@ -1 +1 @@"));
        assert_eq!(page.files[1].status, ForgeFileStatus::Renamed);
        assert_eq!(page.files[1].previous_path.as_deref(), Some("src/old.rs"));
        // A rename with no content change still counted zero on both sides —
        // it has a patch, so it is not binary.
        assert!(!page.files[1].binary);
        assert!(page.files[2].binary);
        assert_eq!((page.files[2].additions, page.files[2].deletions), (None, None));
        assert!(page.files[2].patch.is_none(), "binary: nothing to open onto");
        assert_eq!(page.files[3].status, ForgeFileStatus::Removed);
        // Counted on both sides, so NOT binary — and still no diff, because
        // GitHub withheld it. The two must stay tellable apart: one is a file
        // with no text, the other a file whose text was too big to send.
        assert!(!page.files[4].binary);
        assert_eq!(
            (page.files[4].additions, page.files[4].deletions),
            (Some(4000), Some(3000))
        );
        assert!(page.files[4].patch.is_none(), "withheld, not empty");
        // The mock sends no `Link`, so there is no next page to offer.
        assert!(!page.has_next);

        assert!(list_change_files(&auth, "not-a-repo", 7, 1, 50).await.is_err());
        assert!(list_change_files(&auth, "acme/app", 0, 1, 50).await.is_err());
    }

    /// The four vocabularies folded into one. `conclusion` is meaningless
    /// until the run completes, and a `null` there on a queued run must not
    /// read as "no verdict".
    #[test]
    fn check_vocabularies_fold_into_five_states() {
        assert_eq!(check_run_state("queued", None), ForgeCheckState::Queued);
        assert_eq!(check_run_state("waiting", None), ForgeCheckState::Queued);
        assert_eq!(check_run_state("in_progress", None), ForgeCheckState::Running);
        assert_eq!(
            check_run_state("completed", Some("success")),
            ForgeCheckState::Success
        );
        for failing in ["failure", "timed_out", "startup_failure", "action_required"] {
            assert_eq!(
                check_run_state("completed", Some(failing)),
                ForgeCheckState::Failure,
                "{failing}"
            );
        }
        for neutral in ["neutral", "skipped", "cancelled", "stale"] {
            assert_eq!(
                check_run_state("completed", Some(neutral)),
                ForgeCheckState::Neutral,
                "{neutral}"
            );
        }
        assert_eq!(commit_status_state("success"), ForgeCheckState::Success);
        assert_eq!(commit_status_state("error"), ForgeCheckState::Failure);
        assert_eq!(commit_status_state("failure"), ForgeCheckState::Failure);
        assert_eq!(commit_status_state("pending"), ForgeCheckState::Running);

        // GitHub's seven file statuses over the four a reader distinguishes.
        assert_eq!(file_status("added"), ForgeFileStatus::Added);
        assert_eq!(file_status("copied"), ForgeFileStatus::Added);
        assert_eq!(file_status("removed"), ForgeFileStatus::Removed);
        assert_eq!(file_status("renamed"), ForgeFileStatus::Renamed);
        assert_eq!(file_status("changed"), ForgeFileStatus::Modified);
        assert_eq!(file_status("unchanged"), ForgeFileStatus::Modified);
    }
}

/// `list_open_items` — the auto-processing scan's read — kept apart from the
/// workbench list's tests above, because it reads a different endpoint for a
/// different reason (see its doc).
#[cfg(test)]
mod open_items_tests {
    use super::*;
    use axum::extract::Query;
    use axum::http::HeaderMap;
    use axum::routing::get;
    use axum::Json;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    fn auth_for(api_base: String) -> ResolvedAuth {
        ResolvedAuth {
            provider: ForgeProvider::GitHub,
            server_host: "github.test".into(),
            api_base,
            account_id: "acc-test".into(),
            username: "alice".into(),
            avatar_url: None,
            token: "tok-test".into(),
            scopes: vec![],
        }
    }

    fn item(number: i64, pr: bool) -> serde_json::Value {
        let mut v = serde_json::json!({
            "number": number,
            "title": format!("item {number}"),
            "state": "open",
            "updated_at": "2026-10-14T09:00:00Z",
            "html_url": format!("https://github.test/acme/app/issues/{number}"),
            "user": { "login": "alice" },
            "labels": [{ "name": "bug", "color": "d73a4a" }],
        });
        if pr {
            v["pull_request"] = serde_json::json!({ "merged_at": null });
            v["draft"] = serde_json::json!(true);
        }
        v
    }

    /// Two pages of the mixed feed — a `Link: rel="next"` on the first — or,
    /// with `endless`, a `next` on every page.
    async fn serve(endless: bool) -> (String, Arc<Mutex<Vec<HashMap<String, String>>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = axum::Router::new().route(
            "/repos/acme/app/issues",
            get(move |Query(q): Query<HashMap<String, String>>| {
                let log = log.clone();
                async move {
                    let page: u32 = q.get("page").and_then(|p| p.parse().ok()).unwrap_or(1);
                    log.lock().unwrap().push(q);
                    let mut headers = HeaderMap::new();
                    if endless || page == 1 {
                        headers.insert(
                            "link",
                            format!("<https://api.test/x?page={}>; rel=\"next\"", page + 1)
                                .parse()
                                .unwrap(),
                        );
                    }
                    let rows = if page == 1 {
                        vec![item(1, false), item(2, true)]
                    } else {
                        vec![item(3, false)]
                    };
                    (headers, Json(serde_json::Value::Array(rows)))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{addr}"), seen)
    }

    /// The plain feed, open only, freshest first, cut at `since` server-side,
    /// every page read — and the kinds split off the `pull_request` key.
    #[tokio::test]
    async fn the_scan_reads_every_page_of_the_open_feed_since_the_window() {
        let (base, seen) = serve(false).await;
        let auth = auth_for(base);
        let since = chrono::DateTime::parse_from_rfc3339("2026-10-14T08:00:00.750Z")
            .unwrap()
            .with_timezone(&chrono::Utc);

        let fresh = ScanCursor::default();
        let scan = list_open_items(&auth, "Acme/App", true, false, Some(since), &fresh)
            .await
            .expect("listed");
        assert_eq!(scan.resume, None, "a listing read to its end leaves nothing to carry on");
        let numbers: Vec<i64> = scan.rows.iter().map(|r| r.number).collect();
        assert_eq!(numbers, vec![1, 3], "issues only");
        assert!(scan.rows.iter().all(|r| !r.is_pr));

        let queries = seen.lock().unwrap().clone();
        assert_eq!(queries.len(), 2, "both pages");
        let first = &queries[0];
        assert_eq!(first.get("state").map(String::as_str), Some("open"));
        assert_eq!(first.get("sort").map(String::as_str), Some("updated"));
        // Newest-updated first: an item updated mid-read moves to the front
        // and shifts the rest DOWN — read twice, never skipped.
        assert_eq!(first.get("direction").map(String::as_str), Some("desc"));
        assert_eq!(first.get("per_page").map(String::as_str), Some("100"));
        assert_eq!(
            first.get("since").map(String::as_str),
            Some("2026-10-14T08:00:00Z"),
            "whole seconds, rounded down"
        );
        assert_eq!(queries[1].get("page").map(String::as_str), Some("2"));

        let prs = list_open_items(&auth, "acme/app", false, true, None, &ScanCursor::default())
            .await
            .expect("listed");
        assert_eq!(prs.rows.len(), 1);
        assert!(prs.rows[0].is_pr && prs.rows[0].draft);
        // No window, no parameter.
        assert!(!seen.lock().unwrap().last().unwrap().contains_key("since"));
    }

    /// A server that never stops offering a next page is read up to the
    /// budget and handed on with a cursor — never looped on forever, never
    /// passed off as the whole listing — and the next call carries on from the
    /// page after the last one read.
    #[tokio::test]
    async fn an_endless_feed_stops_at_the_budget_and_carries_on_from_there() {
        let (base, seen) = serve(true).await;
        let auth = auth_for(base);
        let fresh = ScanCursor::default();
        let scan = list_open_items(&auth, "acme/app", true, true, None, &fresh)
            .await
            .expect("listed");
        assert_eq!(seen.lock().unwrap().len(), SCAN_MAX_PAGES as usize);
        let cursor = scan.resume.expect("cut short");
        assert_eq!(cursor.first_page("feed"), Some(SCAN_MAX_PAGES + 1));

        seen.lock().unwrap().clear();
        let more = list_open_items(&auth, "acme/app", true, true, None, &cursor)
            .await
            .expect("listed");
        // Carrying on re-reads the overlap first, then moves on.
        let first_asked = seen.lock().unwrap()[0].get("page").cloned();
        let restart = SCAN_MAX_PAGES + 1 - crate::forge::SCAN_CONTINUATION_OVERLAP_PAGES;
        assert_eq!(first_asked, Some(restart.to_string()));
        assert_eq!(
            more.resume.and_then(|c| c.first_page("feed")),
            Some(restart + SCAN_MAX_PAGES)
        );
    }

    #[tokio::test]
    async fn asking_for_no_kind_asks_nothing() {
        let (base, seen) = serve(false).await;
        let fresh = ScanCursor::default();
        let scan = list_open_items(&auth_for(base), "acme/app", false, false, None, &fresh)
            .await
            .expect("listed");
        assert!(scan.resume.is_none() && scan.rows.is_empty());
        assert!(seen.lock().unwrap().is_empty());
    }
}

/// The list's CI summaries and the held-workflow approval, against a mock
/// GitHub that answers whatever each test scripts — every request recorded, so
/// a test can say what was NOT sent as firmly as what was.
#[cfg(test)]
mod checks_and_approval_tests {
    use super::*;
    use axum::body::Bytes;
    use axum::http::{Method, StatusCode, Uri};
    use axum::response::IntoResponse;
    use axum::Json;
    use std::sync::{Arc, Mutex};

    type Seen = Arc<Mutex<Vec<(String, String, serde_json::Value)>>>;
    /// status, body, optional `Link` header.
    type Reply = (u16, serde_json::Value, Option<String>);
    type Responder = Arc<dyn Fn(&str, &str, &serde_json::Value) -> Reply + Send + Sync>;

    const SHA: &str = "f5a0ccc3e4afc3e221f1188977e2a1c700a27672";
    const OTHER_SHA: &str = "a0ee014837c86a7e34de2eba92176712f7c1072a";

    fn auth_for(api_base: String) -> ResolvedAuth {
        ResolvedAuth {
            provider: ForgeProvider::GitHub,
            server_host: "github.test".into(),
            api_base,
            account_id: "acc-test".into(),
            username: "alice".into(),
            avatar_url: None,
            token: "tok-test".into(),
            scopes: vec!["repo".into()],
        }
    }

    async fn serve(responder: Responder) -> (ResolvedAuth, Seen) {
        let seen: Seen = Arc::default();
        let log = seen.clone();
        let app = axum::Router::new().fallback(move |method: Method, uri: Uri, body: Bytes| {
            let responder = responder.clone();
            let log = log.clone();
            async move {
                let path = uri
                    .path_and_query()
                    .map(|p| p.as_str().to_string())
                    .unwrap_or_default();
                let json: serde_json::Value =
                    serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
                log.lock()
                    .unwrap()
                    .push((method.to_string(), path.clone(), json.clone()));
                let (status, value, link) = responder(method.as_str(), &path, &json);
                let mut response =
                    (StatusCode::from_u16(status).unwrap(), Json(value)).into_response();
                if let Some(link) = link {
                    response.headers_mut().insert("link", link.parse().unwrap());
                }
                response
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (auth_for(format!("http://{addr}")), seen)
    }

    fn not_found() -> Reply {
        (404, serde_json::json!({ "message": "Not Found" }), None)
    }

    fn ok(value: serde_json::Value) -> Reply {
        (200, value, None)
    }

    fn counts(runs: &[(&str, u64)], statuses: &[(&str, u64)]) -> serde_json::Value {
        let total: u64 = runs.iter().chain(statuses).map(|(_, n)| n).sum();
        serde_json::json!({
            "totalCount": total,
            "checkRunCountsByState": runs.iter().map(|(s, n)| serde_json::json!({"state": s, "count": n})).collect::<Vec<_>>(),
            "statusContextCountsByState": statuses.iter().map(|(s, n)| serde_json::json!({"state": s, "count": n})).collect::<Vec<_>>(),
        })
    }

    fn pr_node(rollup: serde_json::Value, suites: serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "commits": { "nodes": [
            { "commit": { "statusCheckRollup": rollup, "checkSuites": { "nodes": suites } } }
        ] } })
    }

    #[test]
    fn the_graphql_endpoint_sits_beside_the_rest_base() {
        assert_eq!(graphql_url("https://api.github.com"), "https://api.github.com/graphql");
        assert_eq!(graphql_url("https://api.github.com/"), "https://api.github.com/graphql");
        assert_eq!(graphql_url("https://ghe.corp.com/api/v3"), "https://ghe.corp.com/api/graphql");
        assert_eq!(graphql_url("https://ghe.corp.com/api/v3/"), "https://ghe.corp.com/api/graphql");
    }

    /// The verified shapes from a real repository: a red run, a run still
    /// going, a fork held for approval (no rollup at all, one Actions suite
    /// "action required"), a change with no CI, one GitHub could not resolve,
    /// and one whose alias came back with an error of its own.
    #[tokio::test]
    async fn one_query_summarizes_a_page_and_unknown_is_not_empty() {
        let (auth, seen) = serve(Arc::new(|method, path, _| {
            assert_eq!((method, path), ("POST", "/graphql"));
            ok(serde_json::json!({
                "data": { "repository": {
                    "p1": pr_node(
                        serde_json::json!({ "state": "FAILURE", "contexts": counts(
                            &[("SUCCESS", 9), ("FAILURE", 1), ("CANCELLED", 1)], &[]) }),
                        serde_json::json!([{ "conclusion": "FAILURE", "app": { "slug": "github-actions" }, "workflowRun": { "databaseId": 1 } }]),
                    ),
                    "p2": pr_node(
                        serde_json::json!({ "state": "PENDING", "contexts": counts(
                            &[("SUCCESS", 7), ("QUEUED", 3)], &[("SUCCESS", 1)]) }),
                        serde_json::json!([]),
                    ),
                    "p3": pr_node(
                        serde_json::Value::Null,
                        serde_json::json!([
                            { "conclusion": "ACTION_REQUIRED", "app": { "slug": "github-actions" }, "workflowRun": { "databaseId": 42 } },
                            // Another App's "action required" is not a held workflow.
                            { "conclusion": "ACTION_REQUIRED", "app": { "slug": "some-bot" }, "workflowRun": null },
                            // A suite that never made a run stays queued forever.
                            { "conclusion": null, "app": { "slug": "dependabot" }, "workflowRun": null },
                        ]),
                    ),
                    "p4": pr_node(serde_json::Value::Null, serde_json::json!([])),
                    "p5": null,
                    "p6": pr_node(serde_json::Value::Null, serde_json::json!([])),
                    // GitHub's own rollup calls a cancelled run a failure; the
                    // fold here does not (see `ForgeCheckState`).
                    "p7": pr_node(
                        serde_json::json!({ "state": "FAILURE", "contexts": counts(&[("SUCCESS", 2), ("CANCELLED", 1)], &[]) }),
                        serde_json::json!([]),
                    ),
                } },
                "errors": [
                    { "type": "NOT_FOUND", "path": ["repository", "p5"], "message": "Could not resolve" },
                    { "type": "FORBIDDEN", "path": ["repository", "p6", "commits"], "message": "Resource not accessible" },
                ],
            }))
        }))
        .await;

        let list = check_summaries(&auth, "Acme/App", &[1, 2, 3, 4, 5, 6, 7]).await;
        assert!(list.available);
        let by = |n: i64| list.items.iter().find(|s| s.number == n);

        let red = by(1).unwrap();
        assert_eq!(red.verdict, Some(ForgeCheckVerdict::Failure));
        assert_eq!(
            red.counts,
            Some(ForgeCheckCounts { passing: 9, failing: 1, pending: 0, neutral: 1, total: 11 })
        );
        let going = by(2).unwrap();
        assert_eq!(going.verdict, Some(ForgeCheckVerdict::Running));
        assert_eq!(going.counts.unwrap().passing, 8, "statuses count too");

        let held = by(3).unwrap();
        assert_eq!(held.verdict, None, "nothing has run yet");
        assert_eq!(held.awaiting_approval, 1, "only GitHub Actions' own held suite");

        let bare = by(4).unwrap();
        assert_eq!((bare.verdict, bare.awaiting_approval), (None, 0), "no CI: present, and empty");

        assert!(by(5).is_none(), "unresolved is unknown");
        assert!(by(6).is_none(), "an error of its own makes it unknown, not empty");
        assert_eq!(by(7).unwrap().verdict, Some(ForgeCheckVerdict::Success));

        // ONE request, the repository as variables, numbers in the text.
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        let body = &seen[0].2;
        assert_eq!(body["variables"], serde_json::json!({ "owner": "acme", "name": "app" }));
        assert!(body["query"].as_str().unwrap().contains("p7: pullRequest(number: 7)"));
    }

    #[tokio::test]
    async fn nothing_to_ask_asks_nothing_and_a_refusal_is_unavailable() {
        let (auth, seen) = serve(Arc::new(|_, _, _| (403, serde_json::json!({}), None))).await;
        let empty = check_summaries(&auth, "acme/app", &[]).await;
        assert!(empty.available && empty.items.is_empty());
        assert!(seen.lock().unwrap().is_empty());

        let refused = check_summaries(&auth, "acme/app", &[1]).await;
        assert_eq!(refused, ForgeCheckSummaryList::unavailable());

        // An error about the whole query (rate limit) leaves nothing to trust.
        let (auth, _) = serve(Arc::new(|_, _, _| {
            ok(serde_json::json!({ "data": null, "errors": [{ "type": "RATE_LIMITED", "message": "API rate limit exceeded" }] }))
        }))
        .await;
        assert!(!check_summaries(&auth, "acme/app", &[1]).await.available);
    }

    /// An Enterprise Server without the per-state counts refuses the query by
    /// SCHEMA; the reduced query is asked at once, and every later page asks it
    /// straight away.
    #[tokio::test]
    async fn a_schema_without_counts_falls_back_once_and_remembers() {
        let (auth, seen) = serve(Arc::new(|_, _, body| {
            let query = body["query"].as_str().unwrap_or_default();
            if query.contains("checkRunCountsByState") {
                return ok(serde_json::json!({ "errors": [{
                    "path": ["query", "repository", "p1", "commits", "nodes", "commit", "statusCheckRollup", "contexts", "checkRunCountsByState"],
                    "extensions": { "code": "undefinedField", "fieldName": "checkRunCountsByState" },
                    "message": "Field 'checkRunCountsByState' doesn't exist on type 'StatusCheckRollupContextConnection'",
                }] }));
            }
            ok(serde_json::json!({ "data": { "repository": {
                "p1": pr_node(serde_json::json!({ "state": "SUCCESS" }), serde_json::json!([])),
            } } }))
        }))
        .await;

        let first = check_summaries(&auth, "acme/app", &[1]).await;
        assert_eq!(first.items[0].verdict, Some(ForgeCheckVerdict::Success));
        assert_eq!(first.items[0].counts, None, "no breakdown to give");
        assert_eq!(seen.lock().unwrap().len(), 2);

        check_summaries(&auth, "acme/app", &[1]).await;
        assert_eq!(seen.lock().unwrap().len(), 3, "remembered: one request");
    }

    // ── held workflows ──────────────────────────────────────────────────────

    fn pull(number: i64, state: &str, head_repo: &str, head_ref: &str, sha: &str) -> serde_json::Value {
        serde_json::json!({
            "number": number,
            "state": state,
            "merged": false,
            "head": { "ref": head_ref, "sha": sha, "repo": { "full_name": head_repo } },
            "base": { "ref": "main", "sha": "0000000000000000000000000000000000000000", "repo": { "full_name": "acme/app" } },
        })
    }

    fn run(id: i64, branch: &str, repo: &str, sha: &str, event: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "name": format!("Test {id}"),
            "event": event,
            "status": "completed",
            "conclusion": "action_required",
            "head_sha": sha,
            "head_branch": branch,
            "head_repository": { "full_name": repo },
            "pull_requests": [],
            "html_url": format!("https://github.test/acme/app/actions/runs/{id}"),
        })
    }

    /// A fork pull request (#7 from `kid/app:fix`) and the held runs GitHub
    /// lists for its head commit — including look-alikes that must NOT count.
    fn fork_repo(open_pulls_on_branch: serde_json::Value, approve_status: u16) -> Responder {
        Arc::new(move |method, path, _| match (method, path) {
            ("GET", "/repos/acme/app/pulls/7") => ok(pull(7, "open", "kid/app", "fix", SHA)),
            ("GET", p) if p.starts_with("/repos/acme/app/actions/runs?") => {
                assert!(p.contains(&format!("head_sha={SHA}")));
                assert!(p.contains("status=action_required"));
                ok(serde_json::json!({ "total_count": 5, "workflow_runs": [
                    run(101, "fix", "kid/app", SHA, "pull_request"),
                    run(102, "fix", "kid/app", SHA, "pull_request"),
                    // Same commit, ANOTHER branch of the same fork.
                    run(103, "other", "kid/app", SHA, "pull_request"),
                    // Same commit and branch name, another fork.
                    run(104, "fix", "someone/app", SHA, "pull_request"),
                    // Not a pull_request run.
                    run(105, "fix", "kid/app", SHA, "pull_request_target"),
                ] }))
            }
            ("GET", p) if p.starts_with("/repos/acme/app/pulls?") => {
                assert!(p.contains("head=kid%3Afix"), "{p}");
                ok(open_pulls_on_branch.clone())
            }
            ("GET", "/repos/acme/app") => {
                ok(serde_json::json!({ "permissions": { "admin": false, "maintain": false, "push": true } }))
            }
            ("POST", p) if p.ends_with("/approve") => {
                let id: i64 = p.split('/').nth(6).unwrap().parse().unwrap();
                let status = if approve_status == 0 { if id == 101 { 201 } else { 403 } } else { approve_status };
                (status, serde_json::json!({}), None)
            }
            _ => not_found(),
        })
    }

    fn approvals(seen: &Seen) -> Vec<String> {
        seen.lock()
            .unwrap()
            .iter()
            .filter(|(m, p, _)| m == "POST" && p.ends_with("/approve"))
            .map(|(_, p, _)| p.clone())
            .collect()
    }

    #[tokio::test]
    async fn the_panel_lists_only_the_runs_this_pull_request_owns() {
        let (auth, _) = serve(fork_repo(serde_json::json!([{ "number": 7 }]), 201)).await;
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        let approval = detail.workflow_approval.expect("held runs");
        let ids: Vec<&str> = approval.runs.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["101", "102"]);
        assert!(!approval.ambiguous && !approval.incomplete);
        assert_eq!(approval.can_approve, Some(true));
        assert_eq!(
            approval.runs[0].url.as_deref(),
            Some("https://github.test/acme/app/actions/runs/101")
        );
    }

    #[tokio::test]
    async fn a_same_repository_change_never_asks_about_held_runs() {
        let (auth, seen) = serve(Arc::new(|method, path, _| match (method, path) {
            ("GET", "/repos/acme/app/pulls/7") => ok(pull(7, "open", "acme/app", "fix", SHA)),
            _ => not_found(),
        }))
        .await;
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        assert!(detail.workflow_approval.is_none());
        assert!(!seen.lock().unwrap().iter().any(|(_, p, _)| p.contains("/actions/runs")));
    }

    #[tokio::test]
    async fn approval_sends_only_the_owned_runs() {
        let (auth, seen) = serve(fork_repo(serde_json::json!([{ "number": 7 }]), 201)).await;
        let result = approve_workflows(&auth, "acme/app", 7, SHA).await.expect("approved");
        assert_eq!(result.approved, 2);
        assert!(result.failed.is_empty() && !result.incomplete);
        assert_eq!(
            approvals(&seen),
            ["/repos/acme/app/actions/runs/101/approve", "/repos/acme/app/actions/runs/102/approve"]
        );
    }

    /// Two open pull requests from one fork branch (against two bases): a
    /// fork's run names no pull request, so neither can claim it. Shown with a
    /// link, never approved from here.
    #[tokio::test]
    async fn runs_shared_with_another_pull_request_are_never_approved_here() {
        let (auth, seen) =
            serve(fork_repo(serde_json::json!([{ "number": 7 }, { "number": 9 }]), 201)).await;
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        assert!(detail.workflow_approval.expect("held").ambiguous);

        let err = approve_workflows(&auth, "acme/app", 7, SHA).await.expect_err("refused");
        assert!(matches!(err, ForgeError::Refused { i18n_key: APPROVE_AMBIGUOUS_I18N_KEY, .. }));
        assert!(approvals(&seen).is_empty(), "zero approvals sent");
    }

    #[tokio::test]
    async fn a_head_that_moved_since_review_is_refused_before_anything_is_sent() {
        let (auth, seen) = serve(fork_repo(serde_json::json!([{ "number": 7 }]), 201)).await;
        let err = approve_workflows(&auth, "acme/app", 7, OTHER_SHA).await.expect_err("refused");
        assert!(matches!(err, ForgeError::Refused { i18n_key: APPROVE_HEAD_CHANGED_I18N_KEY, forbidden: false, .. }));
        assert!(approvals(&seen).is_empty());
        assert!(!seen.lock().unwrap().iter().any(|(_, p, _)| p.contains("/actions/runs")));
    }

    #[tokio::test]
    async fn a_closed_change_is_not_approved() {
        let (auth, seen) = serve(Arc::new(|method, path, _| match (method, path) {
            ("GET", "/repos/acme/app/pulls/7") => ok(pull(7, "closed", "kid/app", "fix", SHA)),
            _ => not_found(),
        }))
        .await;
        let err = approve_workflows(&auth, "acme/app", 7, SHA).await.expect_err("refused");
        assert!(matches!(err, ForgeError::Refused { i18n_key: APPROVE_NOT_OPEN_I18N_KEY, .. }));
        assert!(approvals(&seen).is_empty());
    }

    #[tokio::test]
    async fn refusals_are_reported_run_by_run_and_all_of_them_as_a_permission_error() {
        // 101 goes through, 102 is refused.
        let (auth, _) = serve(fork_repo(serde_json::json!([{ "number": 7 }]), 0)).await;
        let result = approve_workflows(&auth, "acme/app", 7, SHA).await.expect("partial");
        assert_eq!(result.approved, 1);
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].name, "Test 102");

        let (auth, _) = serve(fork_repo(serde_json::json!([{ "number": 7 }]), 403)).await;
        let err = approve_workflows(&auth, "acme/app", 7, SHA).await.expect_err("forbidden");
        assert!(matches!(err, ForgeError::Refused { i18n_key: APPROVE_FORBIDDEN_I18N_KEY, forbidden: true, .. }));
        let app: crate::app_error::AppCommandError = err.into();
        assert_eq!(app.i18n_key.as_deref(), Some(APPROVE_FORBIDDEN_I18N_KEY));
    }

    /// The runs are paged; a page that fails after the first keeps what was
    /// read and says the list may be short — never "none are held".
    #[tokio::test]
    async fn held_runs_are_paged_and_a_failed_page_is_incomplete_not_empty() {
        let (auth, seen) = serve(Arc::new(|method, path, _| match (method, path) {
            ("GET", "/repos/acme/app/pulls/7") => ok(pull(7, "open", "kid/app", "fix", SHA)),
            ("GET", p) if p.starts_with("/repos/acme/app/actions/runs?") && p.ends_with("page=1") => (
                200,
                serde_json::json!({ "workflow_runs": [run(101, "fix", "kid/app", SHA, "pull_request")] }),
                Some("<http://x/next>; rel=\"next\"".into()),
            ),
            ("GET", p) if p.starts_with("/repos/acme/app/actions/runs?") => {
                (500, serde_json::json!({}), None)
            }
            ("GET", p) if p.starts_with("/repos/acme/app/pulls?") => ok(serde_json::json!([{ "number": 7 }])),
            _ => not_found(),
        }))
        .await;
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail");
        let approval = detail.workflow_approval.expect("held");
        assert_eq!(approval.runs.len(), 1);
        assert!(approval.incomplete);
        assert_eq!(approval.can_approve, None, "repository unreadable: unknown, not no");

        let result = approve_workflows(&auth, "acme/app", 7, SHA).await.expect("approved what was found");
        assert!(result.incomplete);
        assert_eq!(approvals(&seen).len(), 1);
    }

    #[tokio::test]
    async fn actions_it_cannot_read_cost_the_section_and_nothing_else() {
        let (auth, _) = serve(Arc::new(|method, path, _| match (method, path) {
            ("GET", "/repos/acme/app/pulls/7") => ok(pull(7, "open", "kid/app", "fix", SHA)),
            ("GET", p) if p.starts_with("/repos/acme/app/actions/runs?") => {
                (403, serde_json::json!({}), None)
            }
            _ => not_found(),
        }))
        .await;
        let detail = change_detail(&auth, "acme/app", 7).await.expect("detail still reads");
        assert!(detail.workflow_approval.is_none());
    }

    #[test]
    fn an_approval_names_a_full_commit_and_nothing_shorter() {
        let req = |sha: &str| super::super::ApproveWorkflowsRequest {
            number: 7,
            head_sha: sha.into(),
            account_id: None,
        };
        assert_eq!(req(&SHA.to_uppercase()).resolve().unwrap(), (7, SHA.to_string()));
        assert!(req("f5a0ccc").resolve().is_err(), "an abbreviation could match an unseen commit");
        assert!(req("").resolve().is_err());
        assert!(req(&"z".repeat(40)).resolve().is_err());
        let zero = super::super::ApproveWorkflowsRequest { number: 0, ..req(SHA) };
        assert!(zero.resolve().is_err());
    }

    #[test]
    fn a_summary_request_is_positive_unique_and_at_most_a_page() {
        let q = super::super::CheckSummariesQuery {
            numbers: [vec![3, 1, 3, 0, -2], (100..300).collect()].concat(),
            account_id: None,
        };
        let numbers = q.resolve();
        assert_eq!(&numbers[..2], &[3, 1]);
        assert_eq!(numbers.len(), super::super::MAX_PER_PAGE as usize);
    }
}

#[cfg(test)]
mod review_tests {
    use std::sync::{Arc, Mutex};

    use axum::body::Bytes;
    use axum::http::{Method, StatusCode, Uri};
    use axum::response::IntoResponse;
    use axum::Json;

    use super::*;

    type Reply = (u16, serde_json::Value, Option<String>);
    type Seen = Arc<Mutex<Vec<(String, String, serde_json::Value)>>>;
    type Responder = Arc<dyn Fn(&str, &str, &serde_json::Value) -> Reply + Send + Sync>;

    fn auth_for(api_base: String) -> ResolvedAuth {
        ResolvedAuth {
            provider: ForgeProvider::GitHub,
            server_host: "github.test".into(),
            api_base,
            account_id: "acc-test".into(),
            username: "alice".into(),
            avatar_url: None,
            token: "tok-test".into(),
            scopes: vec!["repo".into()],
        }
    }

    async fn serve(responder: Responder) -> (ResolvedAuth, Seen) {
        let seen: Seen = Arc::default();
        let log = seen.clone();
        let app = axum::Router::new().fallback(move |method: Method, uri: Uri, body: Bytes| {
            let responder = responder.clone();
            let log = log.clone();
            async move {
                let path = uri
                    .path_and_query()
                    .map(|p| p.as_str().to_string())
                    .unwrap_or_default();
                let json: serde_json::Value =
                    serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
                log.lock()
                    .unwrap()
                    .push((method.to_string(), path.clone(), json.clone()));
                let (status, value, link) = responder(method.as_str(), &path, &json);
                let mut response =
                    (StatusCode::from_u16(status).unwrap(), Json(value)).into_response();
                if let Some(link) = link {
                    response.headers_mut().insert("link", link.parse().unwrap());
                }
                response
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (auth_for(format!("http://{addr}")), seen)
    }

    #[tokio::test]
    async fn graphql_reads_reviews_and_resolved_threads_in_one_request() {
        let (auth, seen) = serve(Arc::new(|method, path, _| {
            assert_eq!((method, path), ("POST", "/graphql"));
            (
                200,
                serde_json::json!({
                    "data": {
                        "repository": {
                            "pullRequest": {
                                "reviews": {
                                    "pageInfo": { "hasNextPage": false },
                                    "nodes": [
                                        {
                                            "id": "PRR_1",
                                            "databaseId": 101,
                                            "state": "CHANGES_REQUESTED",
                                            "body": "Fix the race condition.",
                                            "submittedAt": "2026-12-10T10:00:00Z",
                                            "url": "https://github.com/acme/app/pull/7#pullrequestreview-101",
                                            "author": { "login": "bob", "avatarUrl": "https://avatars.test/bob.png" }
                                        },
                                        {
                                            "id": "PRR_2",
                                            "databaseId": 102,
                                            "state": "APPROVED",
                                            "body": "LGTM",
                                            "submittedAt": "2026-12-10T12:00:00Z",
                                            "url": "https://github.com/acme/app/pull/7#pullrequestreview-102",
                                            "author": { "login": "carol", "avatarUrl": "javascript:alert(1)" }
                                        },
                                        {
                                            "id": "PRR_3",
                                            "databaseId": 103,
                                            "state": "PENDING",
                                            "body": "Draft",
                                            "submittedAt": null,
                                            "url": null,
                                            "author": { "login": "alice", "avatarUrl": null }
                                        }
                                    ]
                                },
                                "reviewThreads": {
                                    "pageInfo": { "hasNextPage": true },
                                    "nodes": [
                                        {
                                            "id": "PRRT_1",
                                            "isResolved": true,
                                            "isOutdated": true,
                                            "resolvedBy": { "login": "alice" },
                                            "path": "src/main.rs",
                                            "line": null,
                                            "startLine": null,
                                            "originalLine": 42,
                                            "diffSide": "RIGHT",
                                            "comments": {
                                                "pageInfo": { "hasNextPage": false },
                                                "nodes": [
                                                    {
                                                        "id": "PRRC_1",
                                                        "databaseId": 201,
                                                        "body": "Use saturating_add here.",
                                                        "createdAt": "2026-12-10T09:59:00Z",
                                                        "updatedAt": "2026-12-10T09:59:00Z",
                                                        "url": "https://github.com/acme/app/pull/7#discussion_r201",
                                                        "diffHunk": "@@ -40,3 +40,3 @@\n-old\n+new",
                                                        "author": { "login": "bob", "avatarUrl": "https://avatars.test/bob.png" },
                                                        "pullRequestReview": { "id": "PRR_1", "databaseId": 101 }
                                                    },
                                                    {
                                                        "id": "PRRC_2",
                                                        "databaseId": 202,
                                                        "body": "Fixed in latest commit.",
                                                        "createdAt": "2026-12-10T11:00:00Z",
                                                        "updatedAt": "2026-12-10T11:05:00Z",
                                                        "url": "https://github.com/acme/app/pull/7#discussion_r202",
                                                        "diffHunk": "@@ -40,3 +40,3 @@\n-old\n+new",
                                                        "author": { "login": "alice", "avatarUrl": null },
                                                        "pullRequestReview": { "id": "PRR_4", "databaseId": 104 }
                                                    }
                                                ]
                                            }
                                        }
                                    ]
                                }
                            }
                        }
                    }
                }),
                None,
            )
        }))
        .await;

        let activity = change_reviews(&auth, "Acme/App", 7).await.expect("reviews");
        assert!(activity.partial, "thread pageInfo.hasNextPage=true sets partial");
        assert_eq!(activity.reviews.len(), 2, "PENDING draft review is skipped");
        assert_eq!(activity.reviews[0].id, "101");
        assert_eq!(activity.reviews[0].verdict, ForgeReviewVerdict::ChangesRequested);
        assert_eq!(activity.reviews[1].verdict, ForgeReviewVerdict::Approved);
        assert_eq!(activity.reviews[1].author_avatar, None, "non-http avatar sanitized");

        assert_eq!(activity.threads.len(), 1);
        let thread = &activity.threads[0];
        assert_eq!(thread.id, "PRRT_1");
        assert!(thread.is_resolved);
        assert!(thread.is_outdated);
        assert_eq!(thread.resolved_by.as_deref(), Some("alice"));
        assert_eq!(thread.original_line, Some(42));
        assert_eq!(thread.side.as_deref(), Some("right"));
        assert_eq!(thread.review_id.as_deref(), Some("101"));
        assert_eq!(thread.comments.len(), 2);
        assert_eq!(thread.comments[0].updated_at, None);
        assert_eq!(
            thread.comments[1].updated_at.as_deref(),
            Some("2026-12-10T11:05:00Z")
        );

        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn rest_fallback_groups_replies_when_graphql_errors() {
        let (auth, seen) = serve(Arc::new(|method, path, _| match (method, path) {
            ("POST", "/graphql") => (
                200,
                serde_json::json!({ "errors": [{ "message": "GraphQL unavailable" }] }),
                None,
            ),
            ("GET", "/repos/acme/app/pulls/7/reviews?per_page=100&page=1") => (
                200,
                serde_json::json!([
                    {
                        "id": 55,
                        "user": { "login": "bob" },
                        "body": "See inline note",
                        "state": "COMMENTED",
                        "submitted_at": "2026-12-10T10:00:00Z",
                        "html_url": "https://github.com/acme/app/pull/7#pullrequestreview-55"
                    }
                ]),
                None,
            ),
            ("GET", "/repos/acme/app/pulls/7/comments?per_page=100&page=1") => (
                200,
                serde_json::json!([
                    {
                        "id": 1001,
                        "pull_request_review_id": 55,
                        "path": "src/lib.rs",
                        "line": 18,
                        "side": "RIGHT",
                        "diff_hunk": "@@ -15,4 +15,4 @@\n+added",
                        "body": "Root comment",
                        "created_at": "2026-12-10T09:59:00Z",
                        "updated_at": "2026-12-10T09:59:00Z",
                        "user": { "login": "bob" }
                    },
                    {
                        "id": 1002,
                        "pull_request_review_id": 56,
                        "in_reply_to_id": 1001,
                        "path": "src/lib.rs",
                        "line": 18,
                        "side": "RIGHT",
                        "body": "Follow-up reply",
                        "created_at": "2026-12-10T10:02:00Z",
                        "updated_at": "2026-12-10T10:02:00Z",
                        "user": { "login": "alice" }
                    }
                ]),
                None,
            ),
            _ => (404, serde_json::json!({}), None),
        }))
        .await;

        let activity = change_reviews(&auth, "acme/app", 7).await.expect("fallback");
        assert!(activity.partial, "REST fallback cannot report resolved state");
        assert_eq!(activity.reviews.len(), 1);
        assert_eq!(activity.reviews[0].verdict, ForgeReviewVerdict::Commented);
        assert_eq!(activity.threads.len(), 1);
        assert_eq!(activity.threads[0].comments.len(), 2);
        assert_eq!(activity.threads[0].comments[0].body, "Root comment");
        assert_eq!(activity.threads[0].comments[1].body, "Follow-up reply");
        assert_eq!(activity.threads[0].review_id.as_deref(), Some("55"));
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn graphql_auth_error_is_not_masked_by_rest_fallback() {
        let (auth, seen) = serve(Arc::new(|method, path, _| match (method, path) {
            ("POST", "/graphql") => (
                401,
                serde_json::json!({ "message": "Bad credentials" }),
                None,
            ),
            _ => panic!("unexpected fallback call {method} {path}"),
        }))
        .await;

        let err = change_reviews(&auth, "acme/app", 7)
            .await
            .expect_err("auth error must propagate directly");
        assert!(matches!(err, ForgeError::Auth(_)), "{err:?}");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn rest_fallback_groups_orphan_replies_sharing_deleted_root() {
        let (auth, _) = serve(Arc::new(|method, path, _| match (method, path) {
            ("POST", "/graphql") => (404, serde_json::json!({}), None),
            ("GET", "/repos/acme/app/pulls/7/reviews?per_page=100&page=1") => {
                (200, serde_json::json!([]), None)
            }
            ("GET", "/repos/acme/app/pulls/7/comments?per_page=100&page=1") => (
                200,
                serde_json::json!([
                    {
                        "id": 2001,
                        "in_reply_to_id": 9999,
                        "path": "src/lib.rs",
                        "line": 10,
                        "side": "RIGHT",
                        "body": "First orphan reply",
                        "created_at": "2026-12-10T10:00:00Z",
                        "updated_at": "2026-12-10T10:00:00Z",
                        "user": { "login": "bob" }
                    },
                    {
                        "id": 2002,
                        "in_reply_to_id": 9999,
                        "path": "src/lib.rs",
                        "line": 10,
                        "side": "RIGHT",
                        "body": "Second orphan reply",
                        "created_at": "2026-12-10T10:01:00Z",
                        "updated_at": "2026-12-10T10:01:00Z",
                        "user": { "login": "alice" }
                    }
                ]),
                None,
            ),
            _ => (404, serde_json::json!({}), None),
        }))
        .await;

        let activity = change_reviews(&auth, "acme/app", 7).await.expect("rest");
        assert!(activity.partial);
        assert_eq!(activity.threads.len(), 1);
        assert_eq!(activity.threads[0].comments.len(), 2);
    }
}
