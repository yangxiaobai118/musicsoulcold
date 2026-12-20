//! Release versions: parsing, ordering and display.
//!
//! Soulcold publishes semantic versions such as `v1.1.0`. Upstream Octo still publishes dated
//! versions such as `2026.10.02`; both are understood so the update check can follow either
//! repository, but a build only compares against releases with the same numbering scheme.

use std::fmt;
use std::sync::LazyLock;

use regex::Regex;

/// `^v?(\d{4})\.(\d{2})\.(\d{2})(?:\.(\d{1,4}))?$`, with ASCII digits only: another script's
/// digits are not a release.
static DATED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^v?([0-9]{4})\.([0-9]{2})\.([0-9]{2})(?:\.([0-9]{1,4}))?$")
        .expect("a fixed pattern compiles")
});

/// `^v?(\d+)\.(\d+)\.(\d+)$`, with ASCII digits only. Soulcold's release tags use this form
/// (`v1.1.0`); the app releases' `desktop-v1.3.2` and `android-v1.3.0` still never parse.
static SEMANTIC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^v?([0-9]+)\.([0-9]+)\.([0-9]+)$").expect("a fixed pattern compiles")
});

/// A release version, either a Soulcold semantic version or an upstream dated version.
///
/// Ordering follows the numbers within one scheme. Releases of different schemes are never
/// compared by the update check: [`Self::same_scheme`] tells them apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ReleaseVersion {
    /// A Soulcold release such as `v1.1.0`, ordered by major, minor, then patch.
    Semantic { major: u64, minor: u64, patch: u64 },
    /// An upstream Octo release such as `2026.10.02.1`, ordered by year, month, day, then patch.
    Dated {
        year: u16,
        month: u8,
        day: u8,
        patch: u16,
    },
}

impl ReleaseVersion {
    /// Parses a release from its text, or `None`. Pass "" when there is no text.
    pub fn try_parse(text: &str) -> Option<Self> {
        // A build version may carry "+<commit>" after it; the release is what is before it.
        let release = text.split('+').next().unwrap_or("").trim();
        if let Some(caps) = DATED.captures(release) {
            return Some(Self::Dated {
                year: caps.get(1)?.as_str().parse::<u16>().ok()?,
                month: caps.get(2)?.as_str().parse::<u8>().ok()?,
                day: caps.get(3)?.as_str().parse::<u8>().ok()?,
                patch: match caps.get(4) {
                    Some(value) => value.as_str().parse::<u16>().ok()?,
                    None => 0,
                },
            });
        }
        let caps = SEMANTIC.captures(release)?;
        Some(Self::Semantic {
            major: caps.get(1)?.as_str().parse::<u64>().ok()?,
            minor: caps.get(2)?.as_str().parse::<u64>().ok()?,
            patch: caps.get(3)?.as_str().parse::<u64>().ok()?,
        })
    }

    /// The release this build came from, e.g. "1.1.0" or "2026.10.02", with the commit cut off.
    pub fn running() -> &'static str {
        crate::VERSION.split('+').next().unwrap_or(crate::VERSION)
    }

    /// True when this is a Soulcold semantic version rather than an upstream dated release.
    pub fn is_semantic(&self) -> bool {
        matches!(self, Self::Semantic { .. })
    }

    /// True when both versions use the same numbering scheme and can be ordered against each
    /// other by the update check.
    pub fn same_scheme(&self, other: &Self) -> bool {
        matches!(
            (self, other),
            (Self::Semantic { .. }, Self::Semantic { .. })
                | (Self::Dated { .. }, Self::Dated { .. })
        )
    }
}

impl fmt::Display for ReleaseVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Semantic {
                major,
                minor,
                patch,
            } => write!(f, "{major}.{minor}.{patch}"),
            Self::Dated {
                year,
                month,
                day,
                patch,
            } => {
                write!(f, "{year:04}.{month:02}.{day:02}")?;
                if *patch > 0 {
                    write!(f, ".{patch}")?;
                }
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dated_and_semantic_releases_parse() {
        for (text, parses, semantic) in [
            ("2026.10.02", true, false),
            ("2026.10.02.1", true, false),
            ("v2026.10.02", true, false),
            ("2026.10.02+ac471ba9406dffe65fe784a94bea5d863622f145", true, false),
            ("v1.1.0", true, true),
            ("1.0.0", true, true),
            ("v1.10.2+abc", true, true),
            ("desktop-v1.3.2", false, false),
            ("android-v1.3.0", false, false),
            ("", false, false),
        ] {
            let parsed = ReleaseVersion::try_parse(text);
            assert_eq!(parsed.is_some(), parses, "{text}");
            assert_eq!(parsed.is_some_and(|v| v.is_semantic()), semantic, "{text}");
        }
    }

    #[test]
    fn releases_compare_by_their_numbers() {
        for (newer, older) in [
            ("2026.10.02.1", "2026.10.02"),
            ("2026.10.10", "2026.10.09"),
            ("2026.11.01", "2026.10.31"),
            ("2027.01.01", "2026.12.31.9"),
        ] {
            let a = ReleaseVersion::try_parse(newer).expect("parses");
            let b = ReleaseVersion::try_parse(older).expect("parses");
            assert!(a.same_scheme(&b));
            assert!(a > b, "{newer} > {older}");
            assert!(b < a, "{older} < {newer}");
        }
    }

    #[test]
    fn semantic_releases_compare_by_their_numbers() {
        for (newer, older) in [
            ("v1.0.1", "v1.0.0"),
            ("v1.1.0", "v1.0.99"),
            ("v2.0.0", "v1.999.999"),
            ("v1.0.10", "v1.0.9"),
        ] {
            let a = ReleaseVersion::try_parse(newer).expect("parses");
            let b = ReleaseVersion::try_parse(older).expect("parses");
            assert!(a.same_scheme(&b));
            assert!(a > b, "{newer} > {older}");
            assert!(b < a, "{older} < {newer}");
        }
    }

    #[test]
    fn the_two_release_schemes_are_kept_apart() {
        let semantic = ReleaseVersion::try_parse("v1.1.0").expect("parses");
        let dated = ReleaseVersion::try_parse("2026.10.02").expect("parses");
        assert!(!semantic.same_scheme(&dated));
        assert!(!dated.same_scheme(&semantic));
        assert!(semantic.same_scheme(&semantic));
        assert!(dated.same_scheme(&dated));
    }

    #[test]
    fn a_release_writes_its_own_shape() {
        let parse = |text| ReleaseVersion::try_parse(text).expect("parses").to_string();
        assert_eq!(parse(" v2026.10.02.0 "), "2026.10.02");
        assert_eq!(parse("2026.10.02.12+abc"), "2026.10.02.12");
        assert_eq!(parse("v1.1.0"), "1.1.0");
        assert_eq!(parse("1.0.0+abc"), "1.0.0");
    }

    #[test]
    fn the_running_release_has_no_commit() {
        assert!(!ReleaseVersion::running().contains('+'));
    }

    #[test]
    fn other_scripts_digits_are_not_a_release() {
        assert!(ReleaseVersion::try_parse("٢٠٢٦.١٠.٠٢").is_none());
        assert!(ReleaseVersion::try_parse("١.٢.٣").is_none());
    }
}
