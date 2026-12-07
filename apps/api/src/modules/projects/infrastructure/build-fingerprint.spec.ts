import type { DetectedStack } from "@korrelo/shared-types";
import { computeBuildFingerprint } from "./build-fingerprint";

const STACK: DetectedStack = {
  language: "Node.js",
  framework: "Next.js",
  packageManager: "npm",
  recommendedPort: 3000,
  startCommand: "npm run start",
  buildCommand: "npm run build",
  entryPoint: null,
};

describe("computeBuildFingerprint", () => {
  it("é determinístico para os mesmos inputs", () => {
    const input = {
      commitSha: "a".repeat(40),
      dockerfile: "FROM node:22-alpine\n",
      dockerignore: ".env\n",
      stack: STACK,
    };
    expect(computeBuildFingerprint(input)).toBe(computeBuildFingerprint(input));
  });

  it("muda com commit, Dockerfile, .dockerignore ou stack", () => {
    const base = {
      commitSha: "a".repeat(40),
      dockerfile: "FROM node:22-alpine\n",
      dockerignore: ".env\n",
      stack: STACK,
    };
    const baseHash = computeBuildFingerprint(base);

    expect(computeBuildFingerprint({ ...base, commitSha: "b".repeat(40) })).not.toBe(baseHash);
    expect(computeBuildFingerprint({ ...base, dockerfile: "FROM node:24-alpine\n" })).not.toBe(baseHash);
    expect(computeBuildFingerprint({ ...base, dockerignore: ".env\n.git\n" })).not.toBe(baseHash);
    expect(
      computeBuildFingerprint({ ...base, stack: { ...STACK, buildCommand: "npm run build:prod" } }),
    ).not.toBe(baseHash);
  });
});
