import { describe, expect, it, vi } from "vitest";

import { retryTransientFilesystemOperation } from "../src/indexer/transient-filesystem-retry.js";

function filesystemError(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated filesystem failure`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the operation to throw");
}

describe("retryTransientFilesystemOperation", () => {
  it("retries EBUSY, EPERM, and EACCES, then returns the first successful result", () => {
    const operation = vi.fn<() => string>(() => "unused")
      .mockImplementationOnce(() => { throw filesystemError("EBUSY"); })
      .mockImplementationOnce(() => { throw filesystemError("EPERM"); })
      .mockImplementationOnce(() => { throw filesystemError("EACCES"); })
      .mockReturnValue("published");

    expect(retryTransientFilesystemOperation(operation)).toBe("published");
    expect(operation).toHaveBeenCalledTimes(4);
  });

  it("rethrows the last transient error after exhausting the fixed five attempts", () => {
    const errors = [
      filesystemError("EBUSY"),
      filesystemError("EPERM"),
      filesystemError("EACCES"),
      filesystemError("EBUSY"),
      filesystemError("EPERM"),
    ];
    let call = 0;
    const operation = vi.fn(() => {
      throw errors[call++];
    });

    const caught = captureError(() => retryTransientFilesystemOperation(operation));

    expect(caught).toBe(errors[4]);
    expect(caught).not.toBe(errors[0]);
    expect(operation).toHaveBeenCalledTimes(5);
  });

  it("propagates a non-transient error immediately without retrying", () => {
    const original = filesystemError("ENOENT");
    const operation = vi.fn(() => { throw original; });

    const caught = captureError(() => retryTransientFilesystemOperation(operation));

    expect(caught).toBe(original);
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
