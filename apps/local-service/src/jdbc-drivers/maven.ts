import { createHash } from 'node:crypto';

import type { MavenArtifact } from '@tiger-database-studio/contracts';

import { PRERELEASE } from './driver-presets';

export const MAVEN_CENTRAL = 'https://repo1.maven.org/maven2';

/** Allowed characters for group, artifact, version and classifier (no path injection). */
const COORDINATE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class MavenError extends Error {}

export function assertCoordinates(artifact: MavenArtifact, version?: string): void {
  const parts = [artifact.group, artifact.artifact, artifact.classifier, version].filter(
    (part): part is string => part !== undefined && part !== '',
  );

  for (const part of parts) {
    if (!COORDINATE.test(part) || part.includes('..')) {
      throw new MavenError(`Invalid Maven coordinate: ${part}`);
    }
  }
}

function artifactBase(artifact: MavenArtifact): string {
  return `${MAVEN_CENTRAL}/${artifact.group.replace(/\./g, '/')}/${artifact.artifact}`;
}

export function jarFileName(artifact: MavenArtifact, version: string): string {
  const classifier = artifact.classifier ? `-${artifact.classifier}` : '';
  return `${artifact.artifact}-${version}${classifier}.jar`;
}

export function coordinatesLabel(artifact: MavenArtifact, version: string): string {
  return [artifact.group, artifact.artifact, version, artifact.classifier]
    .filter(Boolean)
    .join(':');
}

async function fetchOrFail(url: string, what: string): Promise<Response> {
  let response: Response;

  try {
    response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new MavenError(
      `Could not reach Maven Central (${what}): ${(error as Error).message}. Check your internet connection or add the jar files manually.`,
    );
  }

  if (response.status === 404) {
    throw new MavenError(`${what} was not found on Maven Central.`);
  }

  if (!response.ok) {
    throw new MavenError(`Maven Central returned ${response.status} for ${what}.`);
  }

  return response;
}

/**
 * Published versions of an artifact (newest first). Pre-releases and versions
 * not matching `filter` are excluded.
 */
export async function listMavenVersions(
  artifact: MavenArtifact,
  filter?: RegExp,
  limit = 60,
): Promise<string[]> {
  assertCoordinates(artifact);

  const response = await fetchOrFail(
    `${artifactBase(artifact)}/maven-metadata.xml`,
    `${artifact.group}:${artifact.artifact}`,
  );
  const xml = await response.text();

  const versions = [...xml.matchAll(/<version>\s*([^<\s]+)\s*<\/version>/g)]
    .map((match) => match[1])
    .filter((version) => !PRERELEASE.test(version))
    .filter((version) => !filter || filter.test(version));

  // maven-metadata.xml lists versions in release order (oldest to newest).
  return [...new Set(versions)].reverse().slice(0, limit);
}

/** Downloads the jar and verifies it against Maven Central's SHA-1 checksum. */
export async function downloadMavenJar(
  artifact: MavenArtifact,
  version: string,
): Promise<{ fileName: string; data: Buffer; sha1: string }> {
  assertCoordinates(artifact, version);

  const fileName = jarFileName(artifact, version);
  const url = `${artifactBase(artifact)}/${version}/${fileName}`;
  const label = coordinatesLabel(artifact, version);

  const checksum = await fetchOrFail(`${url}.sha1`, `checksum of ${label}`);
  const expected = (await checksum.text()).trim().split(/\s+/)[0]?.toLowerCase();

  if (!expected || !/^[0-9a-f]{40}$/.test(expected)) {
    throw new MavenError(`Maven Central returned an invalid checksum for ${label}.`);
  }

  const response = await fetchOrFail(url, label);
  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha1').update(data).digest('hex');

  if (actual !== expected) {
    throw new MavenError(`Checksum mismatch for ${label}; the file was not saved.`);
  }

  return { fileName, data, sha1: actual };
}
