import { readFileSync, writeFileSync } from "fs";

type Tool = Record<string, any>;

interface Node {
  id: string;
  service?: string;
}

interface Edge {
  from: string;
  to: string;
  label?: string;
}

interface Graph {
  nodes: Node[];
  edges: Edge[];
}

interface OutputField {
  key: string;
  normalized: string;
  path: string[];
  pathNormalized: string[];
}

interface ToolIndexEntry {
  tool: Tool;
  slug: string;
  normalizedSlug: string;
  normalizedName: string;
  toolTokens: string[];
  searchText: string;
  outputFields: OutputField[];
}

interface ReferenceMatch {
  producerSlug: string;
  score: number;
}

const CATALOG_PATH = process.argv.length > 2 ? process.argv[process.argv.length - 1] : undefined;
const OUT_PATH = "dependency_graph.json";

const STOP_WORDS = new Set([
  "a",
  "an",
  "all",
  "and",
  "any",
  "authenticated",
  "by",
  "for",
  "from",
  "get",
  "github",
  "in",
  "list",
  "lists",
  "of",
  "on",
  "or",
  "repository",
  "the",
  "to",
  "tool",
  "using",
  "user",
  "with",
]);

const GENERIC_INPUTS = new Set([
  "base",
  "body",
  "branch",
  "content",
  "description",
  "direction",
  "head",
  "name",
  "org",
  "organization",
  "owner",
  "page",
  "path",
  "perpage",
  "query",
  "ref",
  "repo",
  "repository",
  "sha",
  "since",
  "sort",
  "state",
  "title",
  "type",
  "username",
  "visibility",
]);

const SYNTHETIC_INPUTS = new Set([
  "clientmutationid",
  "client_mutation_id",
  "requestid",
  "request_id",
  "correlationid",
  "correlation_id",
  "idempotencykey",
  "idempotency_key",
]);

const ENTITY_ALIASES: Record<string, string[]> = {
  issue: ["issue", "issues"],
  pullrequest: ["pull", "pullrequest", "pullrequests", "pr"],
  invitation: ["invitation", "invitations"],
  packageversion: ["package", "version", "packageversion"],
  projectcard: ["project", "card", "projectcard"],
  team: ["team", "teams"],
  secret: ["secret", "secrets"],
};

function loadCatalog(): Tool[] {
  if (!CATALOG_PATH) {
    throw new Error("pass the toolkit catalog path as the first argument");
  }
  const data = JSON.parse(readFileSync(CATALOG_PATH, "utf-8"));
  return Array.isArray(data) ? data : (data.tools ?? data.items ?? []);
}

function slugOf(tool: Tool): string | undefined {
  return tool.slug ?? tool.name ?? tool.function?.name;
}

function normalize(value: string): string {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function splitWords(value: string): string[] {
  return String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .split(/[^A-Za-z0-9]+/);
}

function tokenize(value: string): string[] {
  return splitWords(value)
    .map((part) => part.toLowerCase())
    .filter((token) => token && !STOP_WORDS.has(token));
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function collectOutputFields(schema: any, path: string[] = [], fields: OutputField[] = [], seen = new Set<any>()): OutputField[] {
  if (!schema || typeof schema !== "object" || seen.has(schema)) {
    return fields;
  }
  seen.add(schema);

  const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : undefined;
  if (properties) {
    for (const [key, child] of Object.entries(properties)) {
      const nextPath = [...path, key];
      fields.push({
        key,
        normalized: normalize(key),
        path: nextPath,
        pathNormalized: nextPath.map(normalize),
      });
      collectOutputFields(child, nextPath, fields, seen);
    }
  }

  if (schema.$defs && typeof schema.$defs === "object") {
    for (const [key, child] of Object.entries(schema.$defs)) {
      collectOutputFields(child, [...path, key], fields, seen);
    }
  }

  if (schema.items) {
    collectOutputFields(schema.items, [...path, "items"], fields, seen);
  }

  for (const child of Object.values(schema)) {
    if (child && typeof child === "object") {
      collectOutputFields(child, path, fields, seen);
    }
  }

  return fields;
}

function buildIndex(tools: Tool[]): ToolIndexEntry[] {
  return tools
    .map((tool) => {
      const slug = String(slugOf(tool) ?? "");
      if (!slug) {
        return undefined;
      }
      const name = String(tool.name ?? slug);
      const searchText = `${slug} ${name} ${tool.description ?? ""}`.toLowerCase();
      return {
        tool,
        slug,
        normalizedSlug: normalize(slug),
        normalizedName: normalize(name),
        toolTokens: unique(tokenize(`${slug} ${name}`)),
        searchText,
        outputFields: collectOutputFields(tool.outputParameters ?? tool.output ?? {}),
      };
    })
    .filter((entry): entry is ToolIndexEntry => Boolean(entry));
}

function actionPhrases(entry: ToolIndexEntry): string[] {
  const slugTail = entry.slug.replace(/^[A-Z0-9]+_/, "").replace(/_/g, " ").toLowerCase();
  return unique([
    entry.slug.toLowerCase(),
    String(entry.tool.name ?? "").toLowerCase(),
    slugTail,
  ]).filter(Boolean);
}

function findReferencedTools(description: string, index: ToolIndexEntry[]): ReferenceMatch[] {
  const text = String(description ?? "");
  if (!text) {
    return [];
  }

  const lowered = text.toLowerCase();
  const hasDependencyCue =
    /\b(get|obtain|fetch|retrieve|returned by|returned when|use .* first|use .* to get|by listing|from the .* action)\b/i.test(
      text,
    );
  if (!hasDependencyCue) {
    return [];
  }
  const matches = new Map<string, number>();

  for (const entry of index) {
    let score = 0;
    for (const phrase of actionPhrases(entry)) {
      if (!phrase || phrase.length < 8) {
        continue;
      }
      if (lowered.includes(phrase)) {
        score = Math.max(score, phrase === entry.slug.toLowerCase() ? 12 : 10);
      }
      const quoted = `'${phrase}'`;
      if (lowered.includes(quoted)) {
        score = Math.max(score, 13);
      }
    }
    if (score > 0) {
      matches.set(entry.slug, score);
    }
  }

  return [...matches.entries()].map(([producerSlug, score]) => ({ producerSlug, score }));
}

function inferEntityTokens(name: string, description: string): string[] {
  const combined = `${name} ${description}`;
  const tokens = tokenize(combined);
  const filtered = tokens.filter((token) => {
    if (token === "id" || token === "ids" || token === "number" || token === "numbers") {
      return false;
    }
    if (token.endsWith("id") && token.length > 2) {
      return false;
    }
    return true;
  });
  return unique(filtered);
}

function canonicalEntities(tokens: string[]): string[] {
  const set = new Set<string>();
  for (const token of tokens) {
    for (const [entity, aliases] of Object.entries(ENTITY_ALIASES)) {
      if (aliases.includes(token)) {
        set.add(entity);
      }
    }
  }
  return [...set];
}

function producerEntityTokens(producer: ToolIndexEntry): string[] {
  const tokens = unique([
    ...producer.toolTokens,
    ...tokenize(String(producer.tool.description ?? "")),
  ]);
  return canonicalEntities(tokens);
}

function consumerEntityTokens(paramName: string, description: string): string[] {
  return canonicalEntities(inferEntityTokens(paramName, description));
}

function hasExplicitDependencyCue(description: string): boolean {
  return /\b(get|obtain|fetch|retrieve|returned by|returned when|use .* first|use .* to get|by listing|from the .* action)\b/i.test(
    String(description ?? ""),
  );
}

function isDependencyLikeParam(paramName: string, schema: any): boolean {
  const normalized = normalize(paramName);
  if (!normalized || GENERIC_INPUTS.has(normalized) || SYNTHETIC_INPUTS.has(normalized)) {
    return false;
  }

  if (normalized === "id") {
    return /\b(get|obtain|fetch|retrieve|returned by|returned when|by listing|from the .* action)\b/i.test(
      String(schema?.description ?? ""),
    );
  }

  if (
    normalized === "nodeid" ||
    normalized.endsWith("id") ||
    normalized.endsWith("ids") ||
    normalized.endsWith("number") ||
    normalized.endsWith("numbers") ||
    normalized.endsWith("slug") ||
    normalized.endsWith("slugs")
  ) {
    return true;
  }

  const description = String(schema?.description ?? "");
  return hasExplicitDependencyCue(description);
}

function producerVerbBonus(slug: string): number {
  if (/_(LIST|GET|FIND|SEARCH|CREATE|UPLOAD|QUEUE|GENERATE)_/.test(slug)) {
    return 2;
  }
  if (/_(LIST|GET|FIND|SEARCH|CREATE|UPLOAD|QUEUE)$/.test(slug)) {
    return 2;
  }
  return 0;
}

function isLikelyHeuristicProducer(slug: string): boolean {
  return /_(LIST|GET|FIND|SEARCH|CREATE|UPLOAD|QUEUE|GENERATE)_/.test(slug) ||
    /_(LIST|GET|FIND|SEARCH|CREATE|UPLOAD|QUEUE|GENERATE)$/.test(slug);
}

function scoreOutputFieldMatch(paramName: string, description: string, producer: ToolIndexEntry): number {
  const normalizedParam = normalize(paramName);
  const entityTokens = inferEntityTokens(paramName, description);
  const consumerEntities = consumerEntityTokens(paramName, description);
  const producerEntities = producerEntityTokens(producer);
  let best = 0;

  if (consumerEntities.length > 0 && producerEntities.length > 0) {
    const sharedEntities = consumerEntities.filter((entity) => producerEntities.includes(entity));
    if (sharedEntities.length === 0) {
      return 0;
    }
  }

  for (const field of producer.outputFields) {
    let score = 0;

    if (!field.normalized) {
      continue;
    }

    if (field.normalized === normalizedParam) {
      score += 9;
    } else if (
      normalizedParam.length >= 5 &&
      (field.normalized.endsWith(normalizedParam) || normalizedParam.endsWith(field.normalized))
    ) {
      score += 6;
    } else if (
      normalizedParam.includes("number") &&
      field.normalized === "number"
    ) {
      if (entityTokens.length === 0) {
        continue;
      }
      score += 6;
    } else if (
      (normalizedParam === "nodeid" || normalizedParam.endsWith("nodeid")) &&
      field.normalized === "nodeid"
    ) {
      score += 7;
    } else if (
      normalizedParam.endsWith("id") &&
      field.normalized === "id"
    ) {
      score += 5;
    }

    if (score === 0) {
      continue;
    }

    const pathSet = new Set(field.pathNormalized);
    const entityOverlap = entityTokens.filter((token) => pathSet.has(normalize(token)));
    score += entityOverlap.length * 2;

    const toolTokenSet = new Set(producer.toolTokens);
    const toolOverlap = entityTokens.filter((token) => toolTokenSet.has(token));
    score += Math.min(toolOverlap.length * 3, 6);

    if (consumerEntities.length > 0) {
      const sharedEntities = consumerEntities.filter((entity) => producerEntities.includes(entity));
      score += sharedEntities.length * 3;
    }

    if (entityTokens.length > 0 && entityOverlap.length === 0 && toolOverlap.length === 0) {
      continue;
    }

    score += producerVerbBonus(producer.slug);
    best = Math.max(best, score);
  }

  return best;
}

function inferEdges(tools: Tool[]): Graph {
  const index = buildIndex(tools);
  const nodes: Node[] = index.map((entry) => ({
    id: entry.slug,
    service: (entry.tool.tags && entry.tool.tags[0]) || entry.tool.toolkit?.slug,
  }));

  const edgeScores = new Map<string, number>();
  const edges = new Map<string, Edge>();

  const addEdge = (from: string, to: string, label: string | undefined, score: number) => {
    if (!from || !to || from === to || !label) {
      return;
    }
    const key = `${from}=>${to}::${label}`;
    const prev = edgeScores.get(key) ?? -Infinity;
    if (score > prev) {
      edgeScores.set(key, score);
      edges.set(key, { from, to, label });
    }
  };

  for (const consumer of index) {
    const props = consumer.tool.inputParameters?.properties ?? consumer.tool.input?.properties ?? {};
    for (const [paramName, rawSchema] of Object.entries<any>(props)) {
      const description = String(rawSchema?.description ?? "");
      const explicitRefs = findReferencedTools(description, index);

      for (const ref of explicitRefs) {
        addEdge(ref.producerSlug, consumer.slug, paramName, ref.score + producerVerbBonus(ref.producerSlug));
      }

      if (!isDependencyLikeParam(paramName, rawSchema)) {
        continue;
      }

      if (explicitRefs.length > 0) {
        continue;
      }

      const candidates = index
        .filter((producer) => producer.slug !== consumer.slug && isLikelyHeuristicProducer(producer.slug))
        .map((producer) => ({
          producer,
          score: scoreOutputFieldMatch(paramName, description, producer),
        }))
        .filter((candidate) => candidate.score >= 12)
        .sort((a, b) => b.score - a.score);

      const topScore = candidates[0]?.score ?? 0;
      for (const candidate of candidates) {
        if (candidate.score < topScore - 2) {
          continue;
        }
        if (candidate.score < 12) {
          continue;
        }
        addEdge(candidate.producer.slug, consumer.slug, paramName, candidate.score);
      }
    }
  }

  return {
    nodes,
    edges: [...edges.values()].sort((a, b) =>
      a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || String(a.label).localeCompare(String(b.label)),
    ),
  };
}

async function main() {
  const graph = inferEdges(loadCatalog());
  writeFileSync(OUT_PATH, JSON.stringify(graph, null, 2), "utf-8");
  console.error(`wrote ${graph.nodes.length} nodes, ${graph.edges.length} edges to ${OUT_PATH}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
