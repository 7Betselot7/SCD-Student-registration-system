/**
 * Core DB — INT8 (BIGINT) type parser safety.
 * Importing core/db registers the parser as a side effect; we then call it
 * directly to prove normal values convert and unsafe values throw instead
 * of silently rounding.
 */
import { types } from 'pg';
import '../src/core/db'; // side effect: registers the safe INT8 parser

const int8Parser = types.getTypeParser(types.builtins.INT8) as (value: string) => unknown;

describe('INT8 parser (core/db)', () => {
  test('parses normal ids as numbers', () => {
    expect(int8Parser('1')).toBe(1);
    expect(int8Parser('42')).toBe(42);
    expect(int8Parser('0')).toBe(0);
    expect(int8Parser(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('throws a descriptive error for values above the safe range', () => {
    expect(() => int8Parser(String(Number.MAX_SAFE_INTEGER + 1))).toThrow(
      /exceeds JavaScript's safe integer range/,
    );
    expect(() => int8Parser('12345678901234567890')).toThrow(
      /exceeds JavaScript's safe integer range/,
    );
  });

  test('never silently returns a rounded value', () => {
    // parseInt('9007199254740993') would round to 9007199254740992 —
    // the parser must throw rather than hand back the corrupted id.
    expect(() => int8Parser('9007199254740993')).toThrow();
  });
});
