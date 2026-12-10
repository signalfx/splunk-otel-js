const { start, stop } = require('@splunk/otel');
const { logs, SeverityNumber } = require('@opentelemetry/api');

async function main() {
  start({ serviceName: 'logs-example', tracing: false, logging: true });
  try {
    logs.getLogger('example').emit({
      severityNumber: SeverityNumber.INFO,
      body: 'Hello from the OpenTelemetry Logs API',
    });
  } finally {
    await stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
