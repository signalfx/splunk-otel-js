/*
 * Copyright Splunk Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { strict as assert } from 'assert';
import { errorMonitor, EventEmitter } from 'events';
import { dirname, join } from 'path';
import { describe, it } from 'node:test';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { InstrumentationNodeModuleDefinition } from '@opentelemetry/instrumentation';
import { ATTR_DB_QUERY_TEXT } from '@opentelemetry/semantic-conventions';
import { format } from 'mysql2';
import {
  MySQL2Instrumentation,
  MySQL2InstrumentationConfig,
} from '../../../../src/instrumentations/external/mysql2';
import { getQueryText } from '../../../../src/instrumentations/external/mysql2/utils';

type CommandCallback = (
  err: Error | null,
  results?: unknown,
  fields?: unknown
) => void;

class FakeCommand extends EventEmitter {
  query?: string;
}

class FakeConnection extends EventEmitter {
  config = { host: 'localhost', port: 3306, database: 'test' };
  events: string[] = [];
  autoComplete = true;
  preparedStatementExecuteError?: Error;
  preparedStatementConnectionError?: Error;
  private queue: Array<{
    label: string;
    callback?: CommandCallback;
    command: FakeCommand;
  }> = [];
  private active = false;

  query(
    sql: string,
    valuesOrCallback?: unknown | CommandCallback,
    callback?: CommandCallback
  ) {
    const queryCallback =
      typeof valuesOrCallback === 'function'
        ? (valuesOrCallback as CommandCallback)
        : callback;
    return this.enqueue(`query:${sql}`, queryCallback);
  }

  execute(
    sql: string,
    valuesOrCallback?: unknown | CommandCallback,
    callback?: CommandCallback
  ) {
    const executeCallback =
      typeof valuesOrCallback === 'function'
        ? (valuesOrCallback as CommandCallback)
        : callback;
    return this.enqueue(`execute:${sql}`, executeCallback);
  }

  prepare(
    options: string | { sql: string },
    callback?: (err: Error | null, statement: FakePreparedStatement) => void
  ) {
    const sql = typeof options === 'string' ? options : options.sql;
    const statement = new FakePreparedStatement(this, sql);
    const command = this.enqueue(
      `prepare:${sql}`,
      callback && ((err) => callback.call(command, err, statement))
    );
    command.query = sql;
    return command;
  }

  enqueue(label: string, callback?: CommandCallback) {
    const command = new FakeCommand();
    this.events.push(`queued:${label}`);
    this.queue.push({ label, callback, command });
    this.drain();
    return command;
  }

  private drain() {
    if (this.active) {
      return;
    }

    const entry = this.queue.shift();
    if (!entry) {
      return;
    }

    this.active = true;
    this.events.push(`started:${entry.label}`);
    if (!this.autoComplete) {
      return;
    }
    setImmediate(() => {
      this.events.push(`completed:${entry.label}`);
      entry.callback?.call(entry.command, null, [], []);
      entry.command.emit('result', []);
      entry.command.emit('end');
      this.active = false;
      this.drain();
    });
  }
}

class FakePreparedStatement {
  constructor(
    // mysql2's promise wrapper reads this field before delegating to execute().
    public readonly _connection: FakeConnection,
    public readonly query: string
  ) {}

  execute(
    parametersOrCallback?: unknown | CommandCallback,
    callback?: CommandCallback
  ) {
    if (this._connection.preparedStatementExecuteError) {
      const error = this._connection.preparedStatementExecuteError;
      this._connection.preparedStatementExecuteError = undefined;
      throw error;
    }
    if (this._connection.preparedStatementConnectionError) {
      const error = this._connection.preparedStatementConnectionError;
      this._connection.preparedStatementConnectionError = undefined;
      this._connection.emit('error', error);
      return undefined as unknown as FakeCommand;
    }

    const executeCallback =
      typeof parametersOrCallback === 'function'
        ? (parametersOrCallback as CommandCallback)
        : callback;
    return this._connection.enqueue(`prepared:${this.query}`, executeCallback);
  }
}

function createPatchedConnection(
  config: MySQL2InstrumentationConfig = {},
  Connection = FakeConnection
) {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  const instrumentation = new MySQL2Instrumentation({
    ...config,
    enabled: false,
  });
  instrumentation.setTracerProvider(provider);
  const [definition] =
    instrumentation.getModuleDefinitions() as InstrumentationNodeModuleDefinition[];
  const connectionFile = definition.files.find((file) =>
    file.name.replace(/\\/g, '/').endsWith('mysql2/lib/connection.js')
  );
  assert.ok(connectionFile);
  connectionFile.patch(Connection, '3.15.3');

  return { connectionFile, exporter, definition };
}

// Use mysql2's real prepare/execute commands and binary serializer, without a
// server. Only command transport and the server's completion are stubbed.
interface DriverPreparedStatement {
  execute(
    parameters: unknown[],
    callback: CommandCallback
  ): {
    parameters: unknown[];
    start(packet: undefined, connection: object): void;
    onResult: CommandCallback;
  };
}

function createDriverConnection() {
  const mysqlDirectory = dirname(require.resolve('mysql2'));
  const Connection = require(join(mysqlDirectory, 'lib/connection.js'));
  const ConnectionConfig = require(
    join(mysqlDirectory, 'lib/connection_config.js')
  );
  const connection = Object.create(Connection.prototype);
  EventEmitter.call(connection);
  connection.config = new ConnectionConfig({ database: 'test' });
  connection._statements = new Map();
  connection.addCommand = <Command>(command: Command) => command;
  let packet: Buffer | undefined;
  connection.writePacket = (value: { buffer: Buffer }) => {
    // mysql2 writes the protocol header in the transport layer, which is
    // stubbed here. Compare just the serialized command and parameters.
    packet = Buffer.from(value.buffer.subarray(4));
  };

  return {
    Connection,
    execute(parameters: unknown[]) {
      let statement: DriverPreparedStatement | undefined;
      const prepare = connection.prepare(
        'SELECT ?',
        (err: Error | null, result?: DriverPreparedStatement) => {
          assert.ifError(err);
          statement = result;
        }
      );
      prepare.prepareDone(connection);
      assert.ok(statement);
      const command = statement.execute(parameters, (err) => {
        assert.ifError(err);
      });
      assert.strictEqual(command.parameters, parameters);
      command.start(undefined, connection);
      assert.ok(packet);
      command.onResult(null, [], []);
      return packet;
    },
  };
}

function prepareStatement(
  connection: FakeConnection,
  options: string | { sql: string }
) {
  return new Promise<FakePreparedStatement>((resolve, reject) => {
    connection.prepare(options, (err, statement) => {
      if (err) {
        reject(err);
      } else {
        resolve(statement);
      }
    });
  });
}

function executeStatement(
  statement: FakePreparedStatement,
  parameters?: unknown
) {
  return new Promise<void>((resolve, reject) => {
    const callback = (err: Error | null) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    };

    if (parameters === undefined) {
      statement.execute(callback);
    } else {
      statement.execute(parameters, callback);
    }
  });
}

describe('mysql2 prepared statements', () => {
  const parameterCases = [
    {
      label: 'toSqlString methods',
      create() {
        let calls = 0;
        const value = {
          value: 1,
          toSqlString() {
            calls++;
            this.value = 99;
            return 'anything';
          },
        };
        return { parameters: [value], calls: () => calls };
      },
    },
    {
      label: 'JSON property getters',
      create() {
        let calls = 0;
        const value = {
          get value() {
            return ++calls;
          },
        };
        return { parameters: [value], calls: () => calls };
      },
    },
    {
      label: 'parameter array getters',
      create() {
        let calls = 0;
        const parameters = Object.defineProperty([], '0', {
          get() {
            return ++calls;
          },
        });
        return { parameters, calls: () => calls };
      },
    },
    {
      label: 'parameter proxy traps',
      create() {
        let calls = 0;
        const parameters = new Proxy([1], {
          get(target, property, receiver) {
            calls++;
            return Reflect.get(target, property, receiver);
          },
        });
        return { parameters, calls: () => calls };
      },
    },
  ];

  for (const { label, create } of parameterCases) {
    it(`does not add evaluations of ${label} when recording prepared SQL`, () => {
      const driver = createDriverConnection();
      const baseline = create();
      const expectedPacket = driver.execute(baseline.parameters);
      const expectedCalls = baseline.calls();
      const { connectionFile, exporter, definition } = createPatchedConnection(
        {},
        driver.Connection
      );

      try {
        definition.patch!({ format }, '3.15.3');
        const instrumented = create();
        const packet = driver.execute(instrumented.parameters);

        assert.deepEqual(packet, expectedPacket);
        assert.equal(instrumented.calls(), expectedCalls);
        const [span] = exporter.getFinishedSpans();
        assert.ok(span);
        assert.equal(span.attributes[ATTR_DB_QUERY_TEXT], 'SELECT ?');
      } finally {
        connectionFile.unpatch(driver.Connection, '3.15.3');
      }
    });
  }

  for (const withValues of [false, true]) {
    const signature = withValues
      ? 'execute(values, callback)'
      : 'execute(callback)';
    it(`preserves the callback receiver and arguments for ${signature}`, async () => {
      const { connectionFile, exporter } = createPatchedConnection();
      const connection = new FakeConnection();

      try {
        const statement = await prepareStatement(connection, 'SELECT ?');
        let command: FakeCommand | undefined;
        const result = await new Promise<{
          receiver: FakeCommand;
          error: Error | null;
          results: unknown;
          fields: unknown;
          finishedSpanCount: number;
        }>((resolve) => {
          const callback = function (
            this: FakeCommand,
            err: Error | null,
            results?: unknown,
            fields?: unknown
          ) {
            resolve({
              receiver: this,
              error: err,
              results,
              fields,
              finishedSpanCount: exporter.getFinishedSpans().length,
            });
          };
          command = withValues
            ? statement.execute([1], callback)
            : statement.execute(callback);
        });

        assert.strictEqual(result.receiver, command);
        assert.equal(result.error, null);
        assert.deepEqual(result.results, []);
        assert.deepEqual(result.fields, []);
        assert.equal(result.finishedSpanCount, 1);
      } finally {
        connectionFile.unpatch(FakeConnection, '3.15.3');
      }
    });
  }

  it('preserves the prepare callback receiver and arguments', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      let command: FakeCommand | undefined;
      const result = await new Promise<{
        receiver: FakeCommand;
        error: Error | null;
        statement: FakePreparedStatement;
      }>((resolve) => {
        command = connection.prepare(
          'SELECT ?',
          function (this: FakeCommand, err, statement) {
            resolve({ receiver: this, error: err, statement });
          }
        );
      });

      assert.strictEqual(result.receiver, command);
      assert.equal(result.receiver.query, 'SELECT ?');
      assert.equal(result.error, null);
      assert.ok(result.statement instanceof FakePreparedStatement);
      await executeStatement(result.statement, [1]);
      assert.equal(exporter.getFinishedSpans().length, 1);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  const formattingCases: Array<{
    label: string;
    config: MySQL2InstrumentationConfig;
    queryText: string;
  }> = [
    { label: 'unmasked', config: {}, queryText: 'SELECT ?, 42' },
    {
      label: 'masked',
      config: { maskStatement: true },
      queryText: 'SELECT ?, ?',
    },
    {
      label: 'custom masked',
      config: {
        maskStatement: true,
        maskStatementHook: () => 'custom masked query',
      },
      queryText: 'custom masked query',
    },
  ];

  for (const { label, config, queryText } of formattingCases) {
    it(`keeps ${label} prepared SQL consistent across formatter loading and re-enabling`, async () => {
      const { connectionFile, exporter, definition } =
        createPatchedConnection(config);
      const connection = new FakeConnection();

      try {
        const statement = await prepareStatement(connection, 'SELECT ?, 42');
        // mysql2's connection file loads before the main module exports format.
        definition.patch!({ format }, '3.15.3');
        await executeStatement(statement, [11]);

        connectionFile.unpatch(FakeConnection, '3.15.3');
        await executeStatement(statement, [11]);
        assert.equal(exporter.getFinishedSpans().length, 1);

        connectionFile.patch(FakeConnection, '3.15.3');
        await executeStatement(statement, [11]);

        const spans = exporter.getFinishedSpans();
        assert.equal(spans.length, 2);
        assert.deepEqual(
          spans.map((span) => span.attributes[ATTR_DB_QUERY_TEXT]),
          [queryText, queryText]
        );
      } finally {
        connectionFile.unpatch(FakeConnection, '3.15.3');
      }
    });
  }

  it('creates a span when an explicit prepared statement is executed', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      assert.equal(exporter.getFinishedSpans().length, 0);

      await executeStatement(statement, [1]);

      const [span] = exporter.getFinishedSpans();
      assert.ok(span);
      assert.equal(span.name, 'SELECT');
      assert.equal(span.attributes[ATTR_DB_QUERY_TEXT], 'SELECT ?');
      assert.deepEqual(connection.events, [
        'queued:prepare:SELECT ?',
        'started:prepare:SELECT ?',
        'completed:prepare:SELECT ?',
        'queued:prepared:SELECT ?',
        'started:prepared:SELECT ?',
        'completed:prepared:SELECT ?',
      ]);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('supports falsy parameter values in arrays', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      await executeStatement(statement, [0]);
      await executeStatement(statement, [false]);
      await executeStatement(statement, ['']);

      assert.equal(exporter.getFinishedSpans().length, 3);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('supports mysql2 promise prepared-statement delegation', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      const PromisePreparedStatementInfo = require(
        join(
          dirname(require.resolve('mysql2')),
          'lib/promise/prepared_statement_info.js'
        )
      );
      const promiseStatement = new PromisePreparedStatementInfo(
        statement,
        Promise
      );

      await promiseStatement.execute([1]);

      assert.equal(exporter.getFinishedSpans().length, 1);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('waits for completion when executed without a callback', async () => {
    const hookResults: unknown[] = [];
    const { connectionFile, exporter } = createPatchedConnection({
      responseHook: (_span, { queryResults }) => {
        hookResults.push(queryResults);
      },
    });
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      connection.autoComplete = false;
      const command = statement.execute([1]);

      const firstRow = { id: 1 };
      command.emit('result', firstRow);
      command.emit('result', { id: 2 });
      assert.equal(exporter.getFinishedSpans().length, 0);
      assert.deepEqual(hookResults, []);

      command.emit('end');
      assert.equal(exporter.getFinishedSpans().length, 1);
      assert.deepEqual(hookResults, [firstRow]);
      assert.equal(command.listenerCount('result'), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('ends a zero-row execution on command completion', async () => {
    const hookResults: unknown[] = [];
    const { connectionFile, exporter } = createPatchedConnection({
      responseHook: (_span, { queryResults }) => {
        hookResults.push(queryResults);
      },
    });
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      connection.autoComplete = false;
      const command = statement.execute([1]);

      command.emit('end');

      assert.equal(exporter.getFinishedSpans().length, 1);
      assert.deepEqual(hookResults, [undefined]);
      assert.equal(command.listenerCount('result'), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('ends a no-callback execution on error', async () => {
    const hookResults: unknown[] = [];
    const { connectionFile, exporter } = createPatchedConnection({
      responseHook: (_span, { queryResults }) => {
        hookResults.push(queryResults);
      },
    });
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      connection.autoComplete = false;
      const command = statement.execute([1]);
      const error = new Error('query failed');

      command.emit('result', { id: 1 });
      assert.equal(exporter.getFinishedSpans().length, 0);

      let applicationError: Error | undefined;
      command.once('error', (err) => {
        applicationError = err;
      });
      command.emit('error', error);
      command.emit('end');

      assert.strictEqual(applicationError, error);
      const [span] = exporter.getFinishedSpans();
      assert.ok(span);
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, error.message);
      assert.deepEqual(hookResults, []);
      assert.equal(connection.listenerCount('error'), 0);
      assert.equal(command.listenerCount('error'), 0);
      assert.equal(command.listenerCount(errorMonitor), 0);
      assert.equal(command.listenerCount('result'), 0);
      assert.equal(command.listenerCount('end'), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('preserves unhandled command error behavior', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      connection.autoComplete = false;
      const command = statement.execute([1]);
      const error = new Error('query failed');

      assert.throws(() => command.emit('error', error), error);

      const [span] = exporter.getFinishedSpans();
      assert.ok(span);
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, error.message);
      assert.equal(command.listenerCount('error'), 0);
      assert.equal(command.listenerCount(errorMonitor), 0);
      assert.equal(command.listenerCount('end'), 0);
      assert.equal(connection.listenerCount(errorMonitor), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('ends a no-callback execution on a connection error', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      const error = new Error('connection lost');
      connection.preparedStatementConnectionError = error;
      connection.once('error', () => {});

      assert.equal(statement.execute([1]), undefined);

      const [span] = exporter.getFinishedSpans();
      assert.ok(span);
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, error.message);
      assert.equal(connection.listenerCount('error'), 0);
      assert.equal(connection.listenerCount(errorMonitor), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('preserves unhandled connection error behavior', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      const error = new Error('connection lost');
      connection.preparedStatementConnectionError = error;

      assert.throws(() => statement.execute([1]), error);

      const [span] = exporter.getFinishedSpans();
      assert.ok(span);
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, error.message);
      assert.equal(connection.listenerCount(errorMonitor), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('shares one connection error listener across queued executions', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      connection.autoComplete = false;
      const commands = Array.from({ length: 12 }, (_, value) =>
        statement.execute([value])
      );
      const error = new Error('connection lost');

      assert.equal(connection.listenerCount(errorMonitor), 1);
      connection.once('error', () => {});
      connection.emit('error', error);

      const spans = exporter.getFinishedSpans();
      assert.equal(spans.length, commands.length);
      assert.ok(
        spans.every(
          (span) =>
            span.status.code === SpanStatusCode.ERROR &&
            span.status.message === error.message
        )
      );
      assert.equal(connection.listenerCount('error'), 0);
      assert.equal(connection.listenerCount(errorMonitor), 0);
      for (const command of commands) {
        assert.equal(command.listenerCount('error'), 0);
        assert.equal(command.listenerCount('end'), 0);
      }
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('ends the span and rethrows a synchronous execution error', async () => {
    const { connectionFile, exporter } = createPatchedConnection();
    const connection = new FakeConnection();

    try {
      const statement = await prepareStatement(connection, 'SELECT ?');
      const error = new Error('invalid parameters');
      connection.preparedStatementExecuteError = error;

      assert.throws(() => statement.execute([undefined]), error);

      const [span] = exporter.getFinishedSpans();
      assert.ok(span);
      assert.equal(span.status.code, SpanStatusCode.ERROR);
      assert.equal(span.status.message, error.message);
      assert.equal(connection.listenerCount('error'), 0);
    } finally {
      connectionFile.unpatch(FakeConnection, '3.15.3');
    }
  });

  it('restores connection and prepared-statement methods on unpatch', async () => {
    const originalQuery = FakeConnection.prototype.query;
    const originalExecute = FakeConnection.prototype.execute;
    const originalPrepare = FakeConnection.prototype.prepare;
    const { connectionFile } = createPatchedConnection();
    const connection = new FakeConnection();
    const statement = await prepareStatement(connection, 'SELECT ?');
    const originalStatementExecute = FakePreparedStatement.prototype.execute;

    connectionFile.unpatch(FakeConnection, '3.15.3');

    assert.strictEqual(FakeConnection.prototype.query, originalQuery);
    assert.strictEqual(FakeConnection.prototype.execute, originalExecute);
    assert.strictEqual(FakeConnection.prototype.prepare, originalPrepare);
    assert.strictEqual(statement.execute, originalStatementExecute);
  });
});

describe('mysql2 query text formatting', () => {
  it('formats falsy scalar values when provided', () => {
    const cases: Array<[unknown, string]> = [
      [0, 'SELECT 0'],
      [false, 'SELECT false'],
      ['', "SELECT ''"],
    ];

    for (const [value, expected] of cases) {
      assert.equal(getQueryText('SELECT ?', format, value), expected);
      assert.equal(
        getQueryText({ sql: 'SELECT ?', values: value }, format),
        expected
      );
      assert.equal(
        getQueryText({ sql: 'SELECT ?', values: [1] }, format, value),
        expected
      );
    }
  });
});
