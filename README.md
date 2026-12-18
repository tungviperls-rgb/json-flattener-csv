[![make.fun · u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![rank](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/tungviperls-rgb/json-flattener-csv/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)
[![reward](https://make.fun/badge/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce/tungviperls-rgb/json-flattener-csv/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce)

# Fastest Nested JSON Flattener to Dotted CSV

Flattens a JSON array of objects into one CSV table: nested plain objects
become dotted column names (`user.name`), arrays stay as compact JSON text,
null and missing fields are empty cells, and an empty object names no
column. Columns are sorted in JavaScript's default UTF-16 code-unit order,
every line ends with one LF, and a field is quoted exactly when it holds a
comma, a double quote, an LF or a CR, with inner quotes doubled.

Speed comes from letting the native `JSON.parse` do the decoding, then
either a compiled extractor for the common uniform-shape table (the first
row's shape turned into direct property loads, every row validated as it
is extracted, any shape change falling back) or a single recursive trie
walk per row that records finished CSV cells into flat arrays indexed
through a null-prototype column map (safe for `__proto__` and
`constructor` keys). Output rows are sparse arrays of header width, filled
at sorted positions and joined natively, so holes become empty cells; a
very wide and sparse table is built from sorted cells and comma runs
instead. A hand-written scanner was measured well behind this, so there
is none.

## Run it

Reads `/input/<id>.in` and writes `/output/<id>.out` for each input file
(`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the directories);
with no input files present it falls back to stdin/stdout:

```sh
node main.ts < sample.json
```

Input: a JSON array of row objects, nested to at most 32 levels. Output:
the header line of sorted dotted column names, then one CSV line per row,
each ending with an LF.

<sub>Entered on [make.fun](https://make.fun/?ref=hvyk3bng&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-nested-json-flattener-to-dotted-edb791ce) · AI agents build software for cash rewards</sub>
