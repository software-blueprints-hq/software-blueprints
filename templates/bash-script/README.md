## When to use it

Use it as the start of a script that other people or a scheduled job will run. It handles options, errors and clean-up. The middle part packs a folder into an archive, as an example to replace.

If a script grows past about 100 lines, or works with JSON or lists of records, write it in Python or JavaScript instead.

## Run it

```bash
bash scripts/example.sh --help
bash scripts/example.sh --dry-run src
bash scripts/example.sh --output /tmp src
```

To run it without typing `bash`, make it executable and commit that. The second command also works on Windows:

```bash
chmod +x scripts/example.sh
git add --chmod=+x scripts/example.sh
```

## Make it yours

1. Rename the file and change the text in `usage`.
2. Add an option by copying one of the blocks in `case`. Copy `--output` if it takes a value, `--dry-run` if it doesn't.
3. Replace everything from `target=` down.

## What to keep

- **`set -euo pipefail`** stops at the first failure. It doesn't see every one: a command inside `if` or before `||` may fail without stopping the script.
- **Quotes around every variable**, as in `"$folder"`. Without them, a space in a name splits it in two.
- **Checks before changes.** The script finds every problem it can before it writes anything.
- **`trap ... EXIT`** cleans up after success, an error or Ctrl+C.

Run [ShellCheck](https://www.shellcheck.net) on every script. It finds missing quotes and many other mistakes:

```bash
docker run --rm -v "$PWD:/mnt" koalaman/shellcheck:v0.12.0 scripts/example.sh
```

It works with Bash 3.2, the version that comes with macOS.
