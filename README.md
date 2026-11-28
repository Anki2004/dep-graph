# dep-graph

A generator that reads a toolkit's tool catalog and infers a **dependency graph** between tools: which tool produces the value (an `issue_number`, a `pull_number`, a `hook_id`) that another tool needs before it can run.

This matters for AI agents. Before an agent calls `GITHUB_CREATE_AN_ISSUE_COMMENT`, it needs an `issue_number`. The graph tells it to get that from `GITHUB_LIST_REPOSITORY_ISSUES` first, or to ask the user, instead of guessing.

The graph is generated from the catalog, not hand-written, so the same code works on any toolkit with the same catalog shape. It is tested on the GitHub toolkit (893 tools).

## Example

```
GITHUB_LIST_REPOSITORY_ISSUES  --issue_number-->  GITHUB_CREATE_AN_ISSUE_COMMENT
GITHUB_CREATE_A_CHECK_RUN      --check_run_id-->  GITHUB_UPDATE_A_CHECK_RUN
```

Each edge is `producer -> consumer`, and its `label` is the field the producer supplies.

## Results on the GitHub catalog

| Metric | Value |
|---|---|
| Nodes (tools) | 893 |
| Edges | 1,789 |
| Edges with a label | 1,789 (all) |
| Node ids found in the catalog | 100% |

Most common edge labels: `issue_number` (189), `comment_id` (158), `hook_id` (102), `project_number` (96), `team_slug` (81), `runner_id` (80).

## Quick start

Requires Node.js.

```bash
npm install --legacy-peer-deps

# run on any catalog
npm run generate -- path/to/catalog.json

# or run on the bundled GitHub catalog and print summary stats
npm run selfcheck
```

The graph is written to `dependency_graph.json` in the repo root. This file is in `.gitignore`, so generate it locally.

## Input and output

**Input:** a JSON catalog, either an array of tools or an object with a `tools` or `items` array. Each tool uses these fields:

- `slug` (or `name`): the tool id, used as the node id
- `description`
- `inputParameters.properties`: the parameters the tool needs
- `outputParameters`: what the tool returns

**Output:**

```json
{
  "nodes": [{ "id": "GITHUB_CREATE_AN_ISSUE", "service": "issues" }],
  "edges": [{ "from": "GITHUB_LIST_REPOSITORY_ISSUES", "to": "GITHUB_CREATE_AN_ISSUE_COMMENT", "label": "issue_number" }]
}
```

## How it works

The generator in `src/generate.ts` is rule-based and makes no network calls. For every parameter of every tool, it looks for a tool that can supply that value:

1. **Explicit references.** If a parameter's description names another tool and uses wording like "get", "returned by" or "by listing", that tool becomes a producer. This is the highest-confidence signal.
2. **Filtering to real dependencies.** Only parameters that look like references are considered (names ending in `id`, `number` or `slug`, or with a dependency cue in the description). Generic inputs such as `owner`, `repo`, `page` and `sort`, and synthetic ones such as `clientMutationId`, are skipped.
3. **Output-field matching.** For the remaining parameters, it scans the output schemas of candidate producer tools (list, get, find, search, create and similar) and scores how well a returned field matches the parameter name.
4. **Entity agreement.** A candidate must share an entity with the consumer (issue, pull request, team, secret and so on), so an `id` from one object type does not link to a different one.
5. **Thresholds.** Candidates below a minimum score are dropped, and only the top-scoring producers are kept for each parameter.

Edges are de-duplicated and sorted, so output is stable between runs.

## Visualization

`visualize.html` is a single-file graph viewer with no build step.

```bash
npm run generate -- github_catalog.json
python3 -m http.server 8000
# open http://localhost:8000/visualize.html
```

Click **Try Local `dependency_graph.json`**, or load a graph file. Search for a tool, then explore its neighborhood: producers on the left, consumers on the right. Click any card to jump to that tool. Each side is capped so the view stays readable on a graph this dense.

## Project layout

```
src/generate.ts       graph generator
src/selfcheck.ts      runs the generator on the bundled catalog and prints stats
visualize.html        graph viewer
github_catalog.json   GitHub toolkit catalog (893 tools)
generator.json        build and run commands
```

## Limitations

- It is heuristic, so some edges will be wrong or missing. It is not a ground-truth dependency graph.
- Some word lists are tuned to GitHub, such as the stop words and the entity aliases (issue, pull request, team and so on). Other toolkits may need them extended.
- Matching uses names and schemas only. It does not call the real APIs to confirm a dependency.
- There is no labeled evaluation set yet, so precision and recall are not measured.

## Ideas for next steps

- Build a small hand-labeled set of edges and report precision and recall.
- Add an optional LLM pass to confirm or reject borderline edges.
- Move toolkit-specific word lists into a config file.
