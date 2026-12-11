import type { Document } from 'mongodb';
import type { ExplainPlanNode } from '@tiger-database-studio/contracts';

import type { MongoCommand } from './mongo-shell';
import { toPlain } from './mongo-values';

/**
 * EXPLAIN for MongoDB: the command from the editor becomes an `explain`
 * command in `queryPlanner` verbosity (the query is planned, not run), and
 * the plan document becomes the tree the Explain view shows.
 */

const isDocument = (value: unknown): value is Document =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

const documentOr = (value: unknown, fallback: Document = {}): Document =>
  isDocument(value) ? value : fallback;

/** The database command an editor command stands for, to wrap in `explain`. */
export function explainableCommand(command: MongoCommand): Document {
  if (command.kind !== 'collection') {
    throw new Error('EXPLAIN supports find, aggregate, count, distinct, update and delete commands on a collection.');
  }

  const collection = command.collection;
  const [first, second, third] = command.args;
  const { cursor } = command;

  switch (command.method) {
    case 'find':
    case 'findOne':
      return {
        find: collection,
        filter: documentOr(first),
        ...((cursor.projection ?? second) !== undefined && { projection: documentOr(cursor.projection ?? second) }),
        ...(cursor.sort !== undefined && { sort: cursor.sort }),
        ...(cursor.skip !== undefined && { skip: cursor.skip }),
        ...(command.method === 'findOne' ? { limit: 1 } : cursor.limit ? { limit: cursor.limit } : {}),
        ...(cursor.hint !== undefined && { hint: cursor.hint }),
        ...(cursor.collation !== undefined && { collation: cursor.collation }),
      };
    case 'aggregate':
      if (!Array.isArray(first)) throw new Error('aggregate() expects a pipeline array ([ … ]).');
      return {
        aggregate: collection,
        pipeline: first,
        cursor: {},
        ...(cursor.hint !== undefined && { hint: cursor.hint }),
        ...(cursor.collation !== undefined && { collation: cursor.collation }),
      };
    case 'count':
    case 'countDocuments':
      return { count: collection, query: documentOr(first) };
    case 'distinct':
      if (typeof first !== 'string') throw new Error('distinct() expects a field name.');
      return { distinct: collection, key: first, query: documentOr(second) };
    case 'updateOne':
    case 'updateMany':
    case 'replaceOne':
      return {
        update: collection,
        updates: [
          {
            q: documentOr(first),
            u: Array.isArray(second) ? second : documentOr(second),
            multi: command.method === 'updateMany',
            ...(documentOr(third).upsert === true && { upsert: true }),
          },
        ],
      };
    case 'deleteOne':
    case 'deleteMany':
      return {
        delete: collection,
        deletes: [{ q: documentOr(first), limit: command.method === 'deleteOne' ? 1 : 0 }],
      };
    default:
      throw new Error(`EXPLAIN does not support ${command.method}().`);
  }
}

/** Short text of a value for a plan detail. */
function brief(value: unknown, max = 160): string {
  const text = JSON.stringify(toPlain(value));
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Fields a plan stage shows next to its name. */
function stageDetail(stage: Document): string | null {
  const parts: string[] = [];
  if (typeof stage.indexName === 'string') {
    // keyPattern is a document, or already text in some stages (EXPRESS_IXSCAN).
    const pattern =
      typeof stage.keyPattern === 'string' ? stage.keyPattern : stage.keyPattern ? brief(stage.keyPattern) : '';
    parts.push(`index ${stage.indexName}${pattern ? ` ${pattern}` : ''}`);
  }
  if (stage.direction && stage.direction !== 'forward') parts.push(String(stage.direction));
  if (stage.isMultiKey === true) parts.push('multikey');
  if (stage.filter && Object.keys(documentOr(stage.filter)).length > 0) parts.push(`filter ${brief(stage.filter)}`);
  if (stage.sortPattern) parts.push(`sort ${brief(stage.sortPattern)}`);
  if (typeof stage.limitAmount === 'number') parts.push(`limit ${stage.limitAmount}`);
  if (typeof stage.skipAmount === 'number') parts.push(`skip ${stage.skipAmount}`);
  if (stage.transformBy) parts.push(`project ${brief(stage.transformBy)}`);
  if (typeof stage.shardName === 'string') parts.push(`shard ${stage.shardName}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

class PlanBuilder {
  private counter = 0;

  node(label: string, detail: string | null, children: ExplainPlanNode[] = []): ExplainPlanNode {
    return { id: String(++this.counter), label, detail, cost: null, rows: null, children };
  }

  /** A classic plan stage tree (also the `queryPlan` of a slot-based plan). */
  stage(stage: Document): ExplainPlanNode {
    // MongoDB 7+: the slot-based engine keeps the readable tree under queryPlan.
    if (isDocument(stage.queryPlan) && !stage.stage) return this.stage(stage.queryPlan);

    const inputs: Document[] = [
      ...(isDocument(stage.inputStage) ? [stage.inputStage] : []),
      ...(Array.isArray(stage.inputStages) ? stage.inputStages.filter(isDocument) : []),
      // Sharded clusters: one plan per shard.
      ...(Array.isArray(stage.shards)
        ? stage.shards.filter(isDocument).map((shard) => ({
            stage: 'SHARD',
            shardName: shard.shardName,
            inputStage: documentOr(shard.winningPlan),
          }))
        : []),
    ];
    return this.node(
      String(stage.stage ?? 'PLAN'),
      stageDetail(stage),
      inputs.map((input) => this.stage(input)),
    );
  }

  /** queryPlanner section: the winning plan, under the namespace. */
  planner(planner: Document): ExplainPlanNode {
    return this.stage(documentOr(planner.winningPlan));
  }

  /**
   * Aggregation explain: `stages` run in order, so each stage is the parent of
   * the one before it (the last stage is the root, like an SQL plan).
   */
  pipeline(stages: Document[]): ExplainPlanNode {
    let current: ExplainPlanNode | null = null;
    for (const stage of stages) {
      const [name] = Object.keys(stage);
      const body = stage[name] as unknown;
      let node: ExplainPlanNode;
      if (name === '$cursor' && isDocument(body) && isDocument(body.queryPlanner)) {
        node = this.planner(body.queryPlanner);
      } else {
        node = this.node(name ?? 'stage', body === undefined ? null : brief(body));
      }
      if (current) node.children.push(current);
      current = node;
    }
    return current ?? this.node('PIPELINE', null);
  }
}

/** Plan tree of an explain result (find, aggregate, count, write commands). */
export function explainToNodes(explain: Document): ExplainPlanNode[] {
  const builder = new PlanBuilder();

  if (Array.isArray(explain.stages)) return [builder.pipeline(explain.stages.filter(isDocument))];
  if (isDocument(explain.queryPlanner)) return [builder.planner(explain.queryPlanner)];

  // Sharded aggregation: a pipeline per shard.
  if (isDocument(explain.shards)) {
    return Object.entries(explain.shards).map(([shard, body]) => {
      const part = documentOr(body);
      const child = Array.isArray(part.stages)
        ? builder.pipeline(part.stages.filter(isDocument))
        : builder.planner(documentOr(part.queryPlanner));
      return builder.node('SHARD', shard, [child]);
    });
  }

  return [];
}
