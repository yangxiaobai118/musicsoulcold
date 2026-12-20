//! The release check settings (the `Updates` section).

use serde::{Deserialize, Serialize};

/// Whether Soulcold looks for its own new releases, and where. Read fresh at every check, so a
/// change applies without a restart.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, rename_all = "PascalCase")]
pub struct UpdateSettings {
    /// Ask GitHub every 6 hours whether a newer Soulcold release is out, and say so on the
    /// dashboard (default: true). Off means Soulcold never contacts GitHub for this.
    /// Environment variable: UPDATES__CHECK
    pub check: bool,

    /// The GitHub repository whose releases count, as "owner/name". Soulcold's own releases are
    /// the default; set another repository only when you publish a different build.
    /// Environment variable: UPDATES__REPO
    pub repo: String,
}

impl UpdateSettings {
    /// Soulcold's own GitHub repository. Its release tags are versions such as `v1.1.0`.
    pub const DEFAULT_REPO: &'static str = "yangxiaobai118/musicsoulcold";
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self {
            check: true,
            repo: Self::DEFAULT_REPO.to_string(),
        }
    }
}
