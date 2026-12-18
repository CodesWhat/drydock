import { TextDecoder } from 'node:util';
import yaml from 'yaml';
import { parseImageListFile } from '../watchers/providers/file/file-entries.js';

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob']);
const NAME_PART = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

type JsonObject = Record<string, unknown>;
type ImageEntry = { name: string; image: string };

function object(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an object');
  }
  return value as JsonObject;
}

function namePart(value: unknown): string {
  if (typeof value !== 'string' || !NAME_PART.test(value)) {
    throw new Error('Invalid Kubernetes name');
  }
  return value;
}

async function readInput(input: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) {
      throw new Error('Input exceeds limit');
    }
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

function workloadEntries(value: unknown): ImageEntry[] {
  const workload = object(value);
  const kind = workload.kind;
  if (typeof kind !== 'string' || !WORKLOAD_KINDS.has(kind)) {
    throw new Error('Unsupported workload kind');
  }
  const metadata = object(workload.metadata);
  const prefix = [namePart(metadata.namespace), kind.toLowerCase(), namePart(metadata.name)];
  let spec = object(workload.spec);
  if (kind === 'CronJob') {
    spec = object(object(spec.jobTemplate).spec);
  }
  const pod = object(object(spec.template).spec);
  if (!Array.isArray(pod.containers) || pod.containers.length === 0) {
    throw new Error('Expected containers');
  }
  const initContainers = pod.initContainers === undefined ? [] : pod.initContainers;
  if (!Array.isArray(initContainers)) {
    throw new Error('Expected init containers');
  }
  return [...pod.containers, ...initContainers].map((value) => {
    const container = object(value);
    const name = [...prefix, namePart(container.name)].join('__');
    if (typeof container.image !== 'string') {
      throw new Error('Expected image');
    }
    return { name, image: container.image };
  });
}

function imageList(source: string): string {
  const list = object(JSON.parse(source));
  if (list.kind !== 'List' || !Array.isArray(list.items)) {
    throw new Error('Expected a Kubernetes List');
  }
  if (list.metadata !== undefined) {
    const metadata = object(list.metadata);
    if (metadata.continue !== undefined && metadata.continue !== '') {
      throw new Error('Incomplete Kubernetes List');
    }
  }
  const output = yaml.stringify(list.items.flatMap(workloadEntries));
  parseImageListFile(output);
  return output;
}

/** Convert a bounded kubectl JSON List into a validated file-watcher image list. */
export async function runKubernetesImages(
  input: AsyncIterable<Buffer>,
  args: string[],
): Promise<number> {
  if (args.length > 0) {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
      process.stdout.write(
        'Usage: kubectl get deployments,statefulsets,daemonsets,cronjobs -A -o json | node dist/index.js kubernetes-images\n' +
          'Reads at most 16 MiB of JSON from stdin and writes a YAML image list. No cluster access.\n',
      );
      return 0;
    }
    process.stderr.write('kubernetes-images: unsupported arguments; use --help.\n');
    return 2;
  }
  try {
    const output = imageList(await readInput(input));
    process.stdout.write(output);
    return 0;
  } catch {
    process.stderr.write(
      'kubernetes-images: conversion failed. Supply a complete Kubernetes List (at most 16 MiB) with supported workloads, unique container names and valid tag-based images; digest pins are unsupported.\n',
    );
    return 1;
  }
}
