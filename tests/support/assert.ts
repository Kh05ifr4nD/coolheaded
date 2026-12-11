import { expect } from "bun:test";

type Constructor<Value> = abstract new (...args: never[]) => Value;

function assert(value: unknown): asserts value {
  expect(value).toBeTruthy();
}

function assertEquals(actual: unknown, expected: unknown, message?: string): void {
  expect(actual, message).toStrictEqual(expected);
}

function assertStrictEquals(actual: unknown, expected: unknown, message?: string): void {
  expect(actual, message).toBe(expected);
}

function assertStringIncludes(actual: string, expected: string): void {
  expect(actual).toContain(expected);
}

function assertInstanceOf<Value>(
  value: unknown,
  constructor: Constructor<Value>
): asserts value is Value {
  expect(value).toBeInstanceOf(constructor);
}

function checkError(error: unknown, constructor?: Constructor<Error>, message?: string): Error {
  assertInstanceOf(error, constructor ?? Error);
  if (message !== undefined) {
    assertStringIncludes(error.message, message);
  }
  return error;
}

function assertThrows(
  run: () => unknown,
  constructor?: Constructor<Error>,
  message?: string
): Error {
  try {
    run();
  } catch (error) {
    return checkError(error, constructor, message);
  }
  throw new Error("Expected the function to throw");
}

async function assertRejects(
  run: () => Promise<unknown>,
  constructor?: Constructor<Error>,
  message?: string
): Promise<unknown> {
  const promise = run();
  try {
    await promise;
  } catch (error) {
    return checkError(error, constructor, message);
  }
  throw new Error("Expected the promise to reject");
}

export {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows
};
