import { z } from 'zod';
import { API_PARTS } from '@sam/core';
import { OPERATIONS } from '../api.js';
import { SENDS } from '../limited.js';
import type { Operation } from '../opkit.js';
import { byKey, ROUTES, type Route } from './routes.js';

type Json = Record<string, unknown>;

function schemaOf(schema: z.ZodType): Json {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return rest;
}

const TYPES: Record<string, Json> = {
  str: { type: 'string' },
  optStr: { type: 'string' },
  bool: { type: 'boolean' },
  num: { type: 'number' },
  optNum: { type: 'number' },
  obj: { type: 'object' },
};

/**
 * What an action takes, read from its own code: each one asks for its input by name with the
 * helpers in opkit.ts (str(a, 'id')). What an action hands on whole is not listed.
 */
export function inputsOf(op: Operation): Json {
  const properties: Json = {};
  const required: string[] = [];
  const asked = /\b(str|optStr|bool|num|optNum|obj)(?:\$\d+)?\)?\(\w+, ["'](\w+)["']\)/g;
  for (const [, helper = '', name = ''] of op.run.toString().matchAll(asked)) {
    properties[name] = TYPES[helper];
    if (!helper.startsWith('opt') && !required.includes(name)) required.push(name);
  }
  return {
    type: 'object',
    properties,
    ...(required.length === 0 ? {} : { required }),
  };
}

/** "createLookupTable" becomes "Create lookup table". */
const words = (name: string) => {
  const s = name.replace(/([A-Z])/g, (c) => ` ${c.toLowerCase()}`);
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
};

const json = (schema: Json) => ({ 'application/json': { schema } });
const RECORD: Json = {
  type: 'object',
  description: 'The record, with the fields SAM keeps for it. New fields can be added later.',
};
const refuse = (description: string) => ({
  description,
  content: json({ $ref: '#/components/schemas/Error' }),
});
const ERRORS = {
  400: refuse('Something in the request is missing or not right; the message says what.'),
  401: refuse('No valid key.'),
  403: refuse('The key, or the person it stands for, may not do this.'),
  404: refuse('There is no such record (or it is hidden from that person).'),
  409: refuse('It clashes with what is there now, or an Idempotency-Key was used twice.'),
  429: refuse('Too many requests in a minute; Retry-After says how many seconds to wait.'),
};
const REPEAT = { $ref: '#/components/parameters/IdempotencyKey' };

function describe(route: Route): Json {
  const op = OPERATIONS[route.op];
  const query = route.query === undefined ? null : schemaOf(route.query);
  const filters = {
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
    after: { type: 'string', description: 'The "next" of the page before.' },
    ...((query?.properties ?? {}) as Json),
  };
  return {
    operationId: `${route.method.toLowerCase()}${route.path.replace(/[^A-Za-z]+(\w?)/g, (_m, c: string) => c.toUpperCase())}`,
    summary: route.summary,
    description: [
      `Part: ${API_PARTS[route.part]}.`,
      `Needs a role that may ${op?.permission.replace('_', ' ') ?? 'read'}.`,
      SENDS.has(route.op) && route.quiet !== true
        ? 'Reaches a customer, so the key must be allowed to send.'
        : '',
    ]
      .filter((s) => s !== '')
      .join(' '),
    tags: [route.part],
    parameters: [
      ...[...route.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
        ...{ name: m[1], in: 'path', required: true, schema: { type: 'string' } },
      })),
      ...(query === null
        ? []
        : Object.entries(filters).map(([name, schema]) => ({ name, in: 'query', schema }))),
      ...(route.method === 'GET' ? [] : [REPEAT]),
    ],
    ...(route.body === undefined ? {} : { requestBody: { content: json(schemaOf(route.body)) } }),
    responses: {
      [route.method === 'POST' && /^(create|add|log)/.test(route.op) ? 201 : 200]: {
        description: 'Done',
        content: json({
          type: 'object',
          properties:
            query === null
              ? { data: RECORD }
              : {
                  data: { type: 'array', items: RECORD },
                  next: {
                    type: ['string', 'null'],
                    description: 'Pass as "after"; null: no more.',
                  },
                },
        }),
      },
      ...ERRORS,
    },
  };
}

function describeAction(name: string, op: Operation): Json {
  return {
    operationId: name,
    summary: words(name),
    description: `Needs a role that may ${op.permission}. ${op.reads === true ? 'Changes nothing.' : 'Makes a change.'}`,
    tags: ['actions'],
    parameters: op.reads === true ? [] : [REPEAT],
    requestBody: { content: json(inputsOf(op)) },
    responses: {
      200: { description: 'Done', content: json({ type: 'object', properties: { data: {} } }) },
      ...ERRORS,
    },
  };
}

/** The whole API as an OpenAPI 3.1 document, made from the code that answers it. */
export function openApi(): Json {
  const paths: Record<string, Json> = {};
  for (const route of ROUTES) {
    (paths[route.path] ??= {})[route.method.toLowerCase()] = describe(route);
  }
  for (const [name, op] of Object.entries(OPERATIONS)) {
    if (byKey(name, op)) paths[`/actions/${name}`] = { post: describeAction(name, op) };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'SAM',
      version: '1',
      description:
        'Read and change what is in SAM, from other programs on this computer. A key stands for a person and never does more than their role. Addresses and fields keep their meaning; new ones can be added.',
    },
    servers: [{ url: 'http://127.0.0.1:4100/v1' }],
    security: [{ key: [] }],
    tags: [
      ...Object.entries(API_PARTS).map(([name, description]) => ({ name, description })),
      { name: 'actions', description: 'Everything else the screens can do, by its own name.' },
    ],
    paths,
    components: {
      securitySchemes: { key: { type: 'http', scheme: 'bearer' } },
      parameters: {
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          description:
            'Your own name for this change. Sent again within 24 hours, SAM repeats its answer and changes nothing.',
          schema: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: { code: { type: 'string' }, message: { type: 'string' } },
              required: ['code', 'message'],
            },
          },
          required: ['error'],
        },
      },
    },
  };
}
