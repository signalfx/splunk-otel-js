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
import { trace } from '@opentelemetry/api';
import type { Context } from '@opentelemetry/api';
import { loadExtension, noopExtension } from '..';
import { logProfilingError } from '../diagnostics';
import { AsyncHooksContextManager } from './AsyncHooksContextManager';
import type { ProfilingExtension } from '../types';

type ContextRecorder = Pick<ProfilingExtension, 'enterContext' | 'exitContext'>;

export class SpanActivationRecordingContextManager extends AsyncHooksContextManager {
  private _errorLogged = false;

  constructor(
    protected readonly _recorder: ContextRecorder = loadExtension() ??
      noopExtension()
  ) {
    super();
  }

  protected override _enterContext(context: Context): void {
    super._enterContext(context);
    try {
      const span = trace.getSpanContext(context);
      if (span) this._recorder.enterContext(context, span.traceId, span.spanId);
    } catch (error) {
      this._reportRecordingError(error);
    }
  }

  protected override _exitContext(): Context | undefined {
    const context = super._exitContext();
    try {
      if (context) this._recorder.exitContext(context);
    } catch (error) {
      this._reportRecordingError(error);
    }
    return context;
  }

  private _reportRecordingError(error: unknown) {
    if (this._errorLogged) return;
    this._errorLogged = true;
    logProfilingError(
      'Unable to record a profiling context activation.',
      error
    );
  }
}
