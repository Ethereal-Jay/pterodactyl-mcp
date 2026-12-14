// Run against the upstream Panel v2.0.0 checkout. No network or panel credentials needed.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const root = process.argv[2];
const read = file => readFileSync(join(root, file), "utf8");
const dir = "resources/scripts/api/generated/";
const types = ts.createSourceFile("types.ts", read(dir + "types.gen.ts"), ts.ScriptTarget.Latest, true);
const aliases = new Map(types.statements.filter(ts.isTypeAliasDeclaration).map(t => [t.name.text, t.type]));

function schema(t) {
  if (ts.isTypeReferenceNode(t)) {
    const name = t.typeName.getText();
    if (name === "Array") return `z.array(${schema(t.typeArguments[0])})`;
    if (name === "Record") return `z.record(z.string(), ${schema(t.typeArguments[1])})`;
    if (name === "Blob" || name === "File") return "upload";
    if (aliases.has(name)) return schema(aliases.get(name));
  }
  if (ts.isParenthesizedTypeNode(t)) return schema(t.type);
  if (ts.isArrayTypeNode(t)) return `z.array(${schema(t.elementType)})`;
  if (ts.isLiteralTypeNode(t)) return `z.literal(${t.getText()})`;
  if (ts.isUnionTypeNode(t)) {
    const choices = [...new Set(t.types.map(schema))];
    return choices.length === 1 ? choices[0] : `z.union([${choices.join(", ")}])`;
  }
  if (ts.isTypeLiteralNode(t)) {
    const fields = [];
    for (const m of t.members) {
      if (ts.isIndexSignatureDeclaration(m)) return `z.record(z.string(), ${schema(m.type)})`;
      if (m.name.text === "url" && m.parent.parent.name?.text.endsWith("Data")) continue;
      if (m.type.kind === ts.SyntaxKind.NeverKeyword) continue;
      const optional = m.questionToken ? ".optional()" : "";
      let field = schema(m.type) + optional;
      if (t.parent.name?.text === "path" && m.name.text === "force") field = 'z.literal("force")';
      if (t.parent.name?.text === "ApplicationCreateServerRequest" && m.name.text === "egg") {
        field = "z.union([z.number().int().positive(), z.string().regex(/^[1-9][0-9]*$/)])";
      }
      // Laravel paginators accept page even where Scribe documents only per_page.
      if (m.name.text === "per_page" && !t.members.some(p => p.name?.text === "page")) {
        fields.push('"page": z.number().int().positive().optional()');
      }
      if (m.name.text === "lines" && t.parent.name?.text === "query") field = "z.number().int().min(1).max(100).optional()";
      if (t.parent.name?.text === "deploy") {
        if (m.name.text === "dedicated_ip") field = "z.boolean().default(false)";
        if (m.name.text === "port_range") field = "z.array(z.string()).default([])";
      }
      fields.push(`${JSON.stringify(m.name.text)}: ${field}`);
    }
    return `z.object({${fields.join(", ")}}).strict()`;
  }
  if (["string", "number", "boolean", "unknown", "any"].includes(t.getText())) return `z.${t.getText()}()`;
  throw new Error(`Unhandled type: ${t.getText()}`);
}

// Cross-check SDK methods and URI templates against Laravel's route groups.
// Route model binding ({node:id}) and Scribe ({node_id}) name the same slot.
const routeKey = (method, url) => `${method} ${url.replace(/\{[^}]+\}/g, "{}")}`;
const routes = new Map();
for (const scope of ["admin", "application", "client"]) {
  const groups = [{ prefix: `/api/${scope}`, session: false }];
  const source = read(`routes/api-${scope}.php`).replace(/Route::group\(\[\s*'prefix'/g, "Route::group(['prefix'");
  for (const line of source.split("\n")) {
    const group = groups.at(-1);
    const session = group.session || line.includes("RequireSessionAuthentication::class");
    if (line.trim() === "});") {
      groups.pop();
    } else if (/Route::group\(|->group\(/.test(line)) {
      const prefix = line.match(/(?:prefix\(|'prefix' => )'([^']+)'/)?.[1] ?? "";
      groups.push({ prefix: group.prefix + prefix.replace(/\/$/, ""), session });
    } else {
      const route = line.match(/(?:Route::|->)(get|post|patch|put|delete)\('([^']+)'/);
      if (route) routes.set(routeKey(route[1].toUpperCase(), group.prefix + route[2].replace(/\/$/, "")), session);
    }
  }
}

const entries = [];
for (const block of read(dir + "sdk.gen.ts").split("export const ").slice(1)) {
  const url = block.match(/url: '(\/api\/(?:client|application|admin)[^']*)'/)?.[1];
  if (!url) continue;
  const name = block.split(" ")[0];
  const method = block.match(/\?\? client\)\.(\w+)</)[1].toUpperCase();
  const data = aliases.get(block.match(/Options<(\w+Data),/)[1]);
  const key = routeKey(method, url);
  const session = routes.get(key);
  if (!routes.delete(key)) throw new Error(`SDK operation not in Panel routes: ${key}`);
  const encoding = block.includes("formDataBodySerializer") ? "multipart" :
    block.includes("'text/plain'") ? "text" : "json";
  const response = block.match(/responseType: '(\w+)'/)?.[1] ?? "json";
  const meta = { name, method, url, encoding, response, session };
  entries.push(`  { ...${JSON.stringify(meta)}, input: ${schema(data)} },`);
}
if (routes.size || entries.length !== 251) throw new Error(`Review upstream route changes: ${entries.length}, missing: ${[...routes.keys()]}`);
writeFileSync("src/v2-generated.ts", `// Generated by scripts/generate-v2.mjs from Pterodactyl Panel v2.0.0 (see LICENSE.panel.md).
import { z } from "zod";

const upload = z.object({
  filename: z.string().regex(/^[^\\\\/\\r\\n"]+$/),
  base64: z.string().base64(),
  mime: z.string().regex(/^[\\w.+-]+\\/[\\w.+-]+$/).optional(),
}).strict();

export interface Operation {
  name: string;
  method: string;
  url: string;
  encoding: string;
  response: string;
  session: boolean;
  input: z.ZodObject;
}

export const operations: Operation[] = [
${entries.join("\n")}
];
`);
writeFileSync("LICENSE.panel.md", read("LICENSE.md"));
