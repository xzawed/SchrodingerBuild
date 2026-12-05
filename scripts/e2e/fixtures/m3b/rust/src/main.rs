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

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let note = Note {
        text: if args.verbose { "verbose" } else { "ok" },
    };
    let encoded = serde_json::to_string(&note).expect("json");
    let found = Regex::new("ok|verbose").expect("regex").is_match(&encoded);
    println!("{}", add(compute(), i32::from(found)));
}

#[cfg(test)]
mod tests {
    use super::add;

    #[test]
    fn adds() {
        assert_eq!(add(2, 3), 5);
    }
}
