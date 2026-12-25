//! `srn` in this crate: the parts of it that live here, and re-exports of the parts below (the module's own file is in codeg-harness).

pub use codeg_harness::srn::*;
pub mod web;
#[cfg(feature = "tauri-runtime")]
pub mod desktop;

/// Keep the desktop and server instance account offline even when an older
/// client calls the commands directly. Signing out an existing account and
/// cancelling pending requests remain available.
pub(crate) fn require_instance_sign_in() -> Result<(), crate::app_error::AppCommandError> {
    Err(crate::app_error::AppCommandError::configuration_missing(
        "SpaceRing sign-in is disabled in this personal fork",
    )
    .with_detail("srn_sign_in_disabled"))
}
