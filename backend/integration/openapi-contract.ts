/**
 * Shared OpenAPI contract helper (Task 10 — API contract deliverable).
 *
 * Loads `docs/openapi.yaml` (OpenAPI 3.1.0 → JSON Schema 2020-12) and
 * validates JSON response bodies against the documented schemas using Ajv.
 *
 * $ref strategy: every compiled schema is wrapped with the spec's
 * `components` section, so `$ref: '#/components/schemas/…'` is resolved by
 * Ajv's NATIVE JSON-Pointer resolution against the compiled root — no
 * custom recursive resolver. YAML response anchors (`&BadRequest`) are
 * already expanded by js-yaml at load time, so response objects need no
 * resolution either.
 *
 * Used by:
 *   - backend/tests/openapi.contract.test.ts (ordinary suite — spec integrity)
 *   - backend/integration/review-payment-flow.test.ts (real-PostgreSQL journeys)
 */
import fs from 'fs';
import path from 'path';
import { Ajv2020 } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv';
import { load as loadYaml } from 'js-yaml';

export type HttpMethod = 'get' | 'post' | 'patch' | 'put' | 'delete';

export interface JsonContent {
  schema?: Record<string, unknown>;
}

export interface ResponseObject {
  description?: string;
  content?: Record<string, JsonContent | undefined>;
}

export interface OperationObject {
  operationId?: string;
  security?: Array<Record<string, string[]>>;
  responses?: Record<string, ResponseObject | undefined>;
}

export interface OpenApiDocument {
  openapi?: string;
  paths?: Record<string, Record<string, OperationObject | undefined> | undefined>;
  components?: {
    schemas?: Record<string, Record<string, unknown> | undefined>;
    [key: string]: unknown;
  };
}

export interface OperationRef {
  method: HttpMethod;
  path: string;
}

export interface JsonResponseEntry {
  method: HttpMethod;
  path: string;
  status: number;
}

const SPEC_PATH = path.resolve(__dirname, '..', '..', 'docs', 'openapi.yaml');
const HTTP_METHODS: readonly HttpMethod[] = ['get', 'post', 'patch', 'put', 'delete'];

let cachedSpec: OpenApiDocument | null = null;
let cachedAjv: Ajv2020 | null = null;
const responseValidators = new Map<string, ValidateFunction>();
const componentValidators = new Map<string, ValidateFunction>();

/** Parse and cache docs/openapi.yaml (fails loudly when missing). */
export function loadSpec(): OpenApiDocument {
  if (cachedSpec) return cachedSpec;
  if (!fs.existsSync(SPEC_PATH)) {
    throw new Error(`OpenAPI spec not found: ${SPEC_PATH}`);
  }
  const parsed = loadYaml(fs.readFileSync(SPEC_PATH, 'utf8'));
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`OpenAPI spec did not parse to an object: ${SPEC_PATH}`);
  }
  cachedSpec = parsed as OpenApiDocument;
  return cachedSpec;
}

/** Single Ajv instance: 2020-12 dialect (OpenAPI 3.1) + formats. */
function getAjv(): Ajv2020 {
  if (!cachedAjv) {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    cachedAjv = ajv;
  }
  return cachedAjv;
}

/** One operation object from the spec, or undefined when absent. */
export function getOperation(
  pathKey: string,
  method: HttpMethod,
): OperationObject | undefined {
  return loadSpec().paths?.[pathKey]?.[method];
}

export function hasOperation(pathKey: string, method: HttpMethod): boolean {
  return getOperation(pathKey, method) !== undefined;
}

/** Every declared operation (path-item level `parameters` keys excluded). */
export function listOperations(): OperationRef[] {
  const refs: OperationRef[] = [];
  for (const [pathKey, item] of Object.entries(loadSpec().paths ?? {})) {
    for (const method of Object.keys(item ?? {})) {
      if ((HTTP_METHODS as readonly string[]).includes(method)) {
        refs.push({ method: method as HttpMethod, path: pathKey });
      }
    }
  }
  return refs;
}

/** Attach `components` so `#/components/schemas/…` resolves natively. */
function withComponents(
  schema: Record<string, unknown>,
  id: string,
): Record<string, unknown> {
  const components = loadSpec().components ?? {};
  return { $id: id, components, ...schema };
}

/**
 * Compile the documented JSON response schema for one operation status.
 * Throws when the contract does not document that response — the contract
 * must be extended together with the code, never silently skipped.
 */
export function compileResponseSchema(
  pathKey: string,
  method: HttpMethod,
  status: number,
): ValidateFunction {
  const key = `${method.toUpperCase()} ${pathKey} ${status}`;
  const cached = responseValidators.get(key);
  if (cached) return cached;

  const operation = getOperation(pathKey, method);
  if (!operation) {
    throw new Error(`Contract: operation ${key} is not declared in docs/openapi.yaml`);
  }
  const response = operation.responses?.[String(status)];
  if (!response) {
    throw new Error(`Contract: ${key} does not document a ${status} response`);
  }
  const schema = response.content?.['application/json']?.schema;
  if (!schema) {
    throw new Error(`Contract: ${key} ${status} has no application/json schema`);
  }
  const id = `contract:${method}:${status}:${encodeURIComponent(pathKey)}`;
  const validate = getAjv().compile(withComponents(schema, id));
  responseValidators.set(key, validate);
  return validate;
}

/**
 * Validate a JSON response body against the documented schema.
 * Throws with Ajv's error list when the body violates the contract.
 */
export function validateJsonResponse(
  pathKey: string,
  method: HttpMethod,
  status: number,
  body: unknown,
): void {
  const validate = compileResponseSchema(pathKey, method, status);
  if (validate(body)) return;
  const details = (validate.errors ?? [])
    .map((entry) => `${entry.instancePath || '(root)'}: ${entry.message ?? 'invalid'}`)
    .join('; ');
  throw new Error(
    `Contract violation ${method.toUpperCase()} ${pathKey} → ${status}: ${details}`,
  );
}

/** Every response entry that documents an application/json schema. */
export function listJsonResponseEntries(): JsonResponseEntry[] {
  const entries: JsonResponseEntry[] = [];
  for (const ref of listOperations()) {
    const responses = getOperation(ref.path, ref.method)?.responses ?? {};
    for (const [status, response] of Object.entries(responses)) {
      if (response?.content?.['application/json']?.schema) {
        entries.push({ ...ref, status: Number(status) });
      }
    }
  }
  return entries;
}

/** Compile one components.schemas entry (integrity testing). */
export function compileComponentSchema(name: string): ValidateFunction {
  const cached = componentValidators.get(name);
  if (cached) return cached;
  const schema = loadSpec().components?.schemas?.[name];
  if (!schema) {
    throw new Error(`Contract: components.schemas.${name} is missing`);
  }
  const validate = getAjv().compile(withComponents(schema, `component:${name}`));
  componentValidators.set(name, validate);
  return validate;
}

export function listComponentSchemaNames(): string[] {
  return Object.keys(loadSpec().components?.schemas ?? {});
}
