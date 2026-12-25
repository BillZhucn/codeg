//! Update manifest fetching and version comparison.
//!
//! The manifest (`latest.json`) is the same artifact the desktop
//! `tauri-plugin-updater` consults, so desktop and server modes agree on
//! "what is the latest version". Server mode additionally downloads the
//! platform tarball from the deterministic `releases/latest/download/`
//! path (see `install.rs`).

use std::sync::LazyLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;

/// Update manifest URL — mirrors the `endpoints` entry in `tauri.conf.json`
/// so desktop and server modes consult the same source of truth.
pub const UPDATE_MANIFEST_URL: &str =
    "https://github.com/BillZhucn/codeg/releases/latest/download/latest.json";

/// Deterministic base for "latest" release assets (server tarballs + their
/// `.sig` detached signatures). Same channel as the manifest.
pub const RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/BillZhucn/codeg/releases/latest/download";

/// Synced upstream `spacering-net/codeg` release tag (without `v`).
/// Comparing upstream's latest release against this base catches both upstream
/// hotfixes (e.g. `v0.54.1`) and new minor/major versions (e.g. `v0.55.0`).
pub const FORK_UPSTREAM_BASE_VERSION: &str = "0.60.0";

pub const FORK_RELEASES_API_URL: &str =
    "https://api.github.com/repos/BillZhucn/codeg/releases/latest";

pub const UPSTREAM_RELEASES_API_URL: &str =
    "https://api.github.com/repos/spacering-net/codeg/releases/latest";

/// The release assets of one version, whatever the latest is by now.
pub fn release_base(version: &str) -> String {
    format!("https://github.com/BillZhucn/codeg/releases/download/v{version}")
}

/// Short-timeout client for the small manifest fetch. Proxy env vars are
/// sampled at build time, so `init_proxy_from_db` must run before the first
/// request — both startup paths already do that.
static MANIFEST_HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("codeg/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize update manifest client: {e}"))
});

/// Long-lived client for asset downloads (tens of MB). No *overall* request
/// timeout — a slow-but-progressing download must not be killed mid-stream —
/// but a `read_timeout` bounds stalls: a connection that stops delivering
/// bytes is dropped instead of hanging forever and holding the update lock.
static DOWNLOAD_HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(120))
        .user_agent(concat!("codeg/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("failed to initialize update download client: {e}"))
});

pub fn manifest_client() -> Result<&'static reqwest::Client, AppCommandError> {
    MANIFEST_HTTP_CLIENT.as_ref().map_err(|err| {
        AppCommandError::network("Failed to initialize update HTTP client").with_detail(err.clone())
    })
}

pub fn download_client() -> Result<&'static reqwest::Client, AppCommandError> {
    DOWNLOAD_HTTP_CLIENT.as_ref().map_err(|err| {
        AppCommandError::network("Failed to initialize update download client")
            .with_detail(err.clone())
    })
}

#[derive(Debug, Deserialize)]
pub struct LatestManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
}

pub async fn fetch_latest_manifest() -> Result<LatestManifest, AppCommandError> {
    let client = manifest_client()?;
    let response = client.get(UPDATE_MANIFEST_URL).send().await.map_err(|e| {
        AppCommandError::network("Failed to fetch update manifest").with_detail(e.to_string())
    })?;

    if !response.status().is_success() {
        return Err(AppCommandError::network(format!(
            "Update manifest returned status {}",
            response.status()
        )));
    }

    response.json::<LatestManifest>().await.map_err(|e| {
        AppCommandError::network("Failed to parse update manifest").with_detail(e.to_string())
    })
}

pub fn trim_v_prefix(v: &str) -> &str {
    v.strip_prefix('v').unwrap_or(v)
}

/// Strict semver comparison. Non-semver strings are ignored (`false`) rather
/// than triggering bogus update prompts via raw string inequality.
pub fn is_newer(latest: &str, current: &str) -> bool {
    use semver::Version;
    match (
        Version::parse(trim_v_prefix(latest)),
        Version::parse(trim_v_prefix(current)),
    ) {
        (Ok(l), Ok(c)) => l > c,
        _ => false,
    }
}

fn is_trusted_release_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    host == "github.com"
        || (host.ends_with(".githubusercontent.com")
            && host.len() > ".githubusercontent.com".len())
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct GitHubReleaseAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkReleaseOffer {
    pub version: String,
    pub body: String,
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub in_place_supported: bool,
    #[serde(skip)]
    pub server_self_update_available: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamReleaseNotice {
    pub version: String,
    pub base_version: String,
    pub body: String,
    pub date: Option<String>,
    pub html_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DualReleaseCheckOutcome {
    pub update: Option<ForkReleaseOffer>,
    pub upstream_update: Option<UpstreamReleaseNotice>,
}

fn is_installer_candidate(name_lower: &str) -> bool {
    !name_lower.ends_with(".sig")
        && !name_lower.ends_with(".sha256")
        && !name_lower.ends_with(".txt")
        && !name_lower.contains("codeg-server")
}

pub fn select_platform_installer_asset_entry<'a>(
    assets: &'a [GitHubReleaseAsset],
    os: &str,
    arch: &str,
) -> Option<&'a GitHubReleaseAsset> {
    let find_matching = |predicate: &dyn Fn(&str) -> bool| -> Option<&'a GitHubReleaseAsset> {
        assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            is_installer_candidate(&lower) && predicate(&lower)
        })
    };

    match (os, arch) {
        ("windows", "x86_64") => find_matching(&|n| {
            (n.contains("x64") || n.contains("x86_64")) && n.ends_with("-setup.exe")
        })
        .or_else(|| {
            find_matching(&|n| {
                (n.contains("x64") || n.contains("x86_64"))
                    && !n.contains("arm64")
                    && n.ends_with(".exe")
            })
        })
        .or_else(|| {
            find_matching(&|n| {
                (n.contains("x64") || n.contains("x86_64"))
                    && !n.contains("arm64")
                    && n.ends_with(".msi")
            })
        }),
        ("windows", "aarch64") => {
            find_matching(&|n| n.contains("arm64") && n.ends_with("-setup.exe"))
                .or_else(|| find_matching(&|n| n.contains("arm64") && n.ends_with(".exe")))
                .or_else(|| find_matching(&|n| n.contains("arm64") && n.ends_with(".msi")))
        }
        ("macos", "aarch64") => {
            find_matching(&|n| n.contains("aarch64") && n.ends_with(".dmg"))
                .or_else(|| find_matching(&|n| n.contains("arm64") && n.ends_with(".dmg")))
        }
        ("macos", "x86_64") => find_matching(&|n| {
            (n.contains("x64") || n.contains("x86_64")) && n.ends_with(".dmg")
        }),
        ("linux", "x86_64") => find_matching(&|n| {
            (n.contains("amd64") || n.contains("x86_64")) && n.ends_with(".appimage")
        })
        .or_else(|| {
            find_matching(&|n| {
                (n.contains("amd64") || n.contains("x86_64")) && n.ends_with(".deb")
            })
        }),
        ("linux", "aarch64") => find_matching(&|n| {
            (n.contains("arm64") || n.contains("aarch64")) && n.ends_with(".appimage")
        })
        .or_else(|| {
            find_matching(&|n| {
                (n.contains("arm64") || n.contains("aarch64")) && n.ends_with(".deb")
            })
        }),
        _ => None,
    }
}

pub fn select_platform_installer_asset(
    assets: &[GitHubReleaseAsset],
    os: &str,
    arch: &str,
) -> Option<String> {
    select_platform_installer_asset_entry(assets, os, arch)
        .map(|asset| asset.browser_download_url.clone())
}

pub fn has_signed_updater_manifest(
    assets: &[GitHubReleaseAsset],
    installer: Option<&GitHubReleaseAsset>,
) -> bool {
    let Some(installer) = installer else {
        return false;
    };
    let expected_sig_lower = format!("{}.sig", installer.name).to_ascii_lowercase();
    let has_manifest = assets
        .iter()
        .any(|asset| asset.name.eq_ignore_ascii_case("latest.json"));
    let has_signature = assets
        .iter()
        .any(|asset| asset.name.to_ascii_lowercase() == expected_sig_lower);
    has_manifest && has_signature
}

pub fn server_asset_basename(os: &str, arch: &str) -> Option<&'static str> {
    Some(match (os, arch) {
        ("linux", "x86_64") => "codeg-server-linux-x64",
        ("linux", "aarch64") => "codeg-server-linux-arm64",
        ("macos", "x86_64") => "codeg-server-darwin-x64",
        ("macos", "aarch64") => "codeg-server-darwin-arm64",
        ("windows", "x86_64") => "codeg-server-windows-x64",
        _ => return None,
    })
}

pub fn has_signed_server_archive(
    assets: &[GitHubReleaseAsset],
    os: &str,
    arch: &str,
) -> bool {
    let Some(base) = server_asset_basename(os, arch) else {
        return false;
    };
    let ext = if os == "windows" { ".zip" } else { ".tar.gz" };
    let archive_lower = format!("{base}{ext}").to_ascii_lowercase();
    let sig_lower = format!("{archive_lower}.sig");
    let has_archive = assets
        .iter()
        .any(|asset| asset.name.to_ascii_lowercase() == archive_lower);
    let has_sig = assets
        .iter()
        .any(|asset| asset.name.to_ascii_lowercase() == sig_lower);
    has_archive && has_sig
}

pub fn evaluate_fork_release(
    release: &GitHubRelease,
    current_version: &str,
    os: &str,
    arch: &str,
) -> Option<ForkReleaseOffer> {
    if release.draft || release.prerelease {
        return None;
    }
    if !is_newer(&release.tag_name, current_version) {
        return None;
    }
    let version = trim_v_prefix(&release.tag_name).to_string();
    let installer = select_platform_installer_asset_entry(&release.assets, os, arch);
    let download_url = installer
        .map(|asset| asset.browser_download_url.clone())
        .filter(|u| is_trusted_release_url(u));
    let in_place_supported = has_signed_updater_manifest(&release.assets, installer);
    let server_self_update_available = has_signed_server_archive(&release.assets, os, arch);
    let html_url = release
        .html_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_trusted_release_url(s))
        .map(str::to_string)
        .or_else(|| {
            Some(format!(
                "https://github.com/BillZhucn/codeg/releases/tag/{}",
                release.tag_name
            ))
        });
    Some(ForkReleaseOffer {
        version,
        body: release.body.clone().unwrap_or_default(),
        date: release.published_at.clone(),
        download_url,
        html_url,
        in_place_supported,
        server_self_update_available,
    })
}

pub fn evaluate_upstream_release(
    release: &GitHubRelease,
    upstream_base_version: &str,
) -> Option<UpstreamReleaseNotice> {
    if release.draft || release.prerelease {
        return None;
    }
    if !is_newer(&release.tag_name, upstream_base_version) {
        return None;
    }
    let version = trim_v_prefix(&release.tag_name).to_string();
    let html_url = release
        .html_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && is_trusted_release_url(s))
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://github.com/spacering-net/codeg/releases/tag/{}",
                release.tag_name
            )
        });
    Some(UpstreamReleaseNotice {
        version,
        base_version: trim_v_prefix(upstream_base_version).to_string(),
        body: release.body.clone().unwrap_or_default(),
        date: release.published_at.clone(),
        html_url,
    })
}

async fn fetch_latest_github_release(
    url: &str,
) -> Result<Option<GitHubRelease>, AppCommandError> {
    let client = manifest_client()?;
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| {
            AppCommandError::network("Failed to fetch GitHub release metadata")
                .with_detail(e.to_string())
        })?;

    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }

    if !response.status().is_success() {
        return Err(AppCommandError::network(format!(
            "GitHub release API returned status {}",
            response.status()
        )));
    }

    let release = response.json::<GitHubRelease>().await.map_err(|e| {
        AppCommandError::network("Failed to parse GitHub release metadata")
            .with_detail(e.to_string())
    })?;
    Ok(Some(release))
}

pub async fn check_fork_and_upstream_releases(
    current_version: &str,
    upstream_base_version: &str,
) -> Result<DualReleaseCheckOutcome, AppCommandError> {
    let (fork_res, upstream_res) = tokio::join!(
        fetch_latest_github_release(FORK_RELEASES_API_URL),
        fetch_latest_github_release(UPSTREAM_RELEASES_API_URL),
    );

    let fork_release = fork_res?;
    let update = fork_release.as_ref().and_then(|release| {
        evaluate_fork_release(
            release,
            current_version,
            std::env::consts::OS,
            std::env::consts::ARCH,
        )
    });

    let upstream_update = match upstream_res {
        Ok(Some(release)) => evaluate_upstream_release(&release, upstream_base_version),
        Ok(None) => None,
        Err(err) => {
            tracing::warn!("[update] upstream release check failed: {:?}", err);
            None
        }
    };

    Ok(DualReleaseCheckOutcome {
        update,
        upstream_update,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_release(tag: &str, assets: Vec<GitHubReleaseAsset>) -> GitHubRelease {
        GitHubRelease {
            tag_name: tag.to_string(),
            body: Some("## Changes\n- Fixed bug".to_string()),
            published_at: Some("2026-12-12T00:00:00Z".to_string()),
            html_url: None,
            draft: false,
            prerelease: false,
            assets,
        }
    }

    #[test]
    fn newer_by_semver() {
        assert!(is_newer("0.14.12", "0.14.11"));
        assert!(is_newer("v1.0.0", "0.14.11"));
        assert!(!is_newer("0.14.11", "0.14.11"));
        assert!(!is_newer("0.14.10", "0.14.11"));
    }

    #[test]
    fn prerelease_ordering() {
        // A prerelease is older than its release per semver.
        assert!(is_newer("1.0.0", "1.0.0-rc.1"));
        assert!(!is_newer("1.0.0-rc.1", "1.0.0"));
    }

    #[test]
    fn v_prefix_is_ignored() {
        assert!(!is_newer("v0.14.11", "0.14.11"));
    }

    #[test]
    fn non_semver_returns_false() {
        assert!(!is_newer("nightly-2", "nightly-1"));
        assert!(!is_newer("same", "same"));
    }

    #[test]
    fn untrusted_urls_are_rejected_and_server_archive_is_checked() {
        let mut release = sample_release(
            "v0.55.2",
            vec![GitHubReleaseAsset {
                name: "codeg_0.55.2_x64-setup.exe".to_string(),
                browser_download_url: "http://evil.example/codeg.exe".to_string(),
            }],
        );
        release.html_url = Some("https://evil.example/tag/v0.55.2".to_string());
        let offer = evaluate_fork_release(&release, "0.55.1", "windows", "x86_64")
            .expect("expected offer");
        assert!(offer.download_url.is_none());
        assert_eq!(
            offer.html_url.as_deref(),
            Some("https://github.com/BillZhucn/codeg/releases/tag/v0.55.2")
        );
        assert!(!offer.server_self_update_available);

        let with_server = sample_release(
            "v0.55.2",
            vec![
                GitHubReleaseAsset {
                    name: "codeg-server-linux-x64.tar.gz".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.55.2/codeg-server-linux-x64.tar.gz".to_string(),
                },
                GitHubReleaseAsset {
                    name: "codeg-server-linux-x64.tar.gz.sig".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.55.2/codeg-server-linux-x64.tar.gz.sig".to_string(),
                },
            ],
        );
        let linux_offer = evaluate_fork_release(&with_server, "0.55.1", "linux", "x86_64")
            .expect("expected linux offer");
        assert!(linux_offer.server_self_update_available);
        assert!(
            !evaluate_fork_release(&with_server, "0.55.1", "windows", "x86_64")
                .expect("expected windows offer")
                .server_self_update_available
        );
    }

    #[test]
    fn selects_windows_x64_nsis_installer_over_checksums_and_other_arches() {
        let assets = vec![
            GitHubReleaseAsset {
                name: "SHA256SUMS.txt".to_string(),
                browser_download_url: "https://example.com/SHA256SUMS.txt".to_string(),
            },
            GitHubReleaseAsset {
                name: "codeg_0.54.3_arm64-setup.exe".to_string(),
                browser_download_url: "https://example.com/arm64.exe".to_string(),
            },
            GitHubReleaseAsset {
                name: "codeg_0.54.3_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/x64.exe".to_string(),
            },
        ];

        assert_eq!(
            select_platform_installer_asset(&assets, "windows", "x86_64").as_deref(),
            Some("https://example.com/x64.exe")
        );
    }

    #[test]
    fn evaluate_fork_release_offers_newer_version_with_download_and_html_urls() {
        let release = sample_release(
            "v0.54.3",
            vec![GitHubReleaseAsset {
                name: "codeg_0.54.3_x64-setup.exe".to_string(),
                browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.3/codeg_0.54.3_x64-setup.exe".to_string(),
            }],
        );

        let offer = evaluate_fork_release(&release, "0.54.2", "windows", "x86_64")
            .expect("expected fork update offer");
        assert_eq!(offer.version, "0.54.3");
        assert_eq!(
            offer.download_url.as_deref(),
            Some("https://github.com/BillZhucn/codeg/releases/download/v0.54.3/codeg_0.54.3_x64-setup.exe")
        );
        assert_eq!(
            offer.html_url.as_deref(),
            Some("https://github.com/BillZhucn/codeg/releases/tag/v0.54.3")
        );
        assert!(evaluate_fork_release(&release, "0.54.3", "windows", "x86_64").is_none());
    }

    #[test]
    fn evaluate_fork_release_marks_in_place_only_when_manifest_and_sig_exist() {
        let exe_only = sample_release(
            "v0.54.6",
            vec![GitHubReleaseAsset {
                name: "codeg_0.54.6_x64-setup.exe".to_string(),
                browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe".to_string(),
            }],
        );
        let offer_exe_only = evaluate_fork_release(&exe_only, "0.54.5", "windows", "x86_64")
            .expect("expected offer");
        assert!(!offer_exe_only.in_place_supported);

        let missing_sig = sample_release(
            "v0.54.6",
            vec![
                GitHubReleaseAsset {
                    name: "codeg_0.54.6_x64-setup.exe".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe".to_string(),
                },
                GitHubReleaseAsset {
                    name: "latest.json".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/latest.json".to_string(),
                },
            ],
        );
        let offer_missing_sig =
            evaluate_fork_release(&missing_sig, "0.54.5", "windows", "x86_64")
                .expect("expected offer");
        assert!(!offer_missing_sig.in_place_supported);

        let signed = sample_release(
            "v0.54.6",
            vec![
                GitHubReleaseAsset {
                    name: "codeg_0.54.6_x64-setup.exe".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe".to_string(),
                },
                GitHubReleaseAsset {
                    name: "codeg_0.54.6_x64-setup.exe.sig".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/codeg_0.54.6_x64-setup.exe.sig".to_string(),
                },
                GitHubReleaseAsset {
                    name: "latest.json".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.54.6/latest.json".to_string(),
                },
            ],
        );
        let offer_signed = evaluate_fork_release(&signed, "0.54.5", "windows", "x86_64")
            .expect("expected offer");
        assert!(offer_signed.in_place_supported);

        let offer_macos = evaluate_fork_release(&signed, "0.54.5", "macos", "aarch64")
            .expect("expected offer on macos without mac installer");
        assert!(offer_macos.download_url.is_none());
        assert!(!offer_macos.in_place_supported);
    }

    #[test]
    fn scheme_a_fork_build_ordering_and_offer() {
        // Transition from legacy bare 0.56.2 to Scheme A <X.Y.Z-N>, numeric
        // build ordering (2 < 10), and next upstream patch/minor bumps.
        assert!(is_newer("0.59.0-1", "0.56.2"));
        assert!(is_newer("0.59.0-2", "0.59.0-1"));
        assert!(is_newer("0.59.0-10", "0.59.0-2"));
        assert!(!is_newer("0.59.0-2", "0.59.0-10"));
        assert!(is_newer("0.59.1-1", "0.59.0-10"));
        assert!(is_newer("0.60.0-1", "0.59.1-2"));

        let signed = sample_release(
            "v0.59.0-1",
            vec![
                GitHubReleaseAsset {
                    name: "codeg_0.59.0-1_x64-setup.exe".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.59.0-1/codeg_0.59.0-1_x64-setup.exe".to_string(),
                },
                GitHubReleaseAsset {
                    name: "codeg_0.59.0-1_x64-setup.exe.sig".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.59.0-1/codeg_0.59.0-1_x64-setup.exe.sig".to_string(),
                },
                GitHubReleaseAsset {
                    name: "latest.json".to_string(),
                    browser_download_url: "https://github.com/BillZhucn/codeg/releases/download/v0.59.0-1/latest.json".to_string(),
                },
            ],
        );
        let offer = evaluate_fork_release(&signed, "0.56.2", "windows", "x86_64")
            .expect("expected Scheme A fork update offer");
        assert_eq!(offer.version, "0.59.0-1");
        assert!(offer.in_place_supported);
    }

    #[test]
    fn evaluate_upstream_release_catches_hotfix_and_minor_against_base() {
        let hotfix = sample_release("v0.54.1", vec![]);
        let minor = sample_release("v0.55.0", vec![]);
        let same = sample_release("v0.54.0", vec![]);

        let hotfix_notice = evaluate_upstream_release(&hotfix, "0.54.0")
            .expect("upstream 0.54.1 should be noticed against 0.54.0 base");
        assert_eq!(hotfix_notice.version, "0.54.1");
        assert_eq!(hotfix_notice.base_version, "0.54.0");

        let minor_notice = evaluate_upstream_release(&minor, "0.54.0")
            .expect("upstream 0.55.0 should be noticed against 0.54.0 base");
        assert_eq!(minor_notice.version, "0.55.0");

        assert!(evaluate_upstream_release(&same, "0.54.0").is_none());
    }
}
