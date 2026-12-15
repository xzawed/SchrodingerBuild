use clap::Parser;
use regex::Regex;
use serde::Serialize;

#[derive(Parser)]
struct Args {
    #[arg(long)]
    verbose: bool,
}

#[derive(Serialize)]
struct Note {
    text: &'static str,
}

fn add(a: i32, b: i32) -> i32 {
    a + b
}

/// The debugger measurement stops on the first line of this function.
fn compute() -> i32 {
    let answer = 42;
    let doubled = add(answer, answer);
    doubled / 2
}

/// The value display measurement (M8 R3) stops on the last line of this function.
fn show() -> usize {
    let text = String::from("m3b-text");
    let slice: &str = &text[..3];
    let numbers = vec![6, 7];
    let maybe = Some(42);
    text.len() + slice.len() + numbers.len() + maybe.unwrap_or(0) as usize
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let note = Note {
        text: if args.verbose { "verbose" } else { "ok" },
    };
    let encoded = serde_json::to_string(&note).expect("json");
    let found = Regex::new("ok|verbose").expect("regex").is_match(&encoded);
    println!("{} {}", add(compute(), i32::from(found)), show());
}

#[cfg(test)]
mod tests {
    use super::add;

    #[test]
    fn adds() {
        assert_eq!(add(2, 3), 5);
    }
}
