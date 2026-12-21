//! Challenge prompts from the embedded `templates.json` (MIT, `Ikaleio/dubias`).

use std::sync::LazyLock;

use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;

use crate::model_fingerprint::{Challenge, Error};

#[derive(Deserialize)]
struct Language {
    space: String,
    openings: Vec<String>,
    actions: Vec<String>,
    request: String,
    rules: String,
    endings: Vec<String>,
    separators: Vec<String>,
    start: String,
}

#[derive(Deserialize)]
struct Templates {
    languages: Vec<Language>,
}

static TEMPLATES: LazyLock<Vec<Language>> = LazyLock::new(|| {
    serde_json::from_str::<Templates>(include_str!("templates.json"))
        .expect("templates.json is valid")
        .languages
});

/// A uniform index below `length` from the OS CSPRNG, using rejection sampling.
fn random_index(length: usize) -> Result<usize, Error> {
    if length == 0 {
        return Err(Error::new("Cannot select from an empty template list."));
    }
    let length = length as u64;
    let limit = (1u64 << 32) / length * length;
    let mut rng = OsRng;
    loop {
        let value = u64::from(rng.next_u32());
        if value < limit {
            return Ok((value % length) as usize);
        }
    }
}

fn choose<T>(values: &[T]) -> Result<&T, Error> {
    Ok(&values[random_index(values.len())?])
}

/// Random challenges in one of the supported languages, each asking for a
/// distinct count from 292 to 332.
pub fn generate_challenges(count: usize) -> Result<Vec<Challenge>, Error> {
    if !(1..=3).contains(&count) {
        return Err(Error::new("count must be an integer from 1 to 3."));
    }
    let mut available: Vec<u64> = (292..=332).collect();
    let mut lengths = Vec::with_capacity(count);
    while lengths.len() < count {
        lengths.push(available.remove(random_index(available.len())?));
    }
    lengths
        .into_iter()
        .enumerate()
        .map(|(index, length)| {
            let language = choose(&TEMPLATES)?;
            let request = language
                .request
                .replacen("{action}", choose(&language.actions)?, 1)
                .replacen("{count}", &length.to_string(), 1);
            let prompt = [
                choose(&language.openings)?.as_str(),
                &request,
                &language.rules,
                choose(&language.endings)?,
                choose(&language.separators)?,
                &language.start,
            ]
            .join(&language.space);
            Ok(Challenge {
                id: format!("probe-{}-{}", index + 1, uuid::Uuid::new_v4()),
                expected_count: length,
                prompt,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_distinct_expected_counts_in_range() {
        let challenges = generate_challenges(3).unwrap();
        assert_eq!(challenges.len(), 3);
        let mut counts: Vec<u64> = challenges.iter().map(|c| c.expected_count).collect();
        for &count in &counts {
            assert!((292..=332).contains(&count));
        }
        counts.sort();
        counts.dedup();
        assert_eq!(counts.len(), 3);
        assert!(generate_challenges(0).is_err());
        assert!(generate_challenges(4).is_err());
    }
}
