// LOCKED: false
export const name = 'orchestration-pacs-fallback';
export const inject = ['tools'];

/**
 * PACS 传输路由决策。
 * packageAvailable 来自当前运行环境观测。
 * callIntent.resource 仅接受原文列出的三个 REST 资源。
 */
export function resolvePacsRoute(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('input must be an object');
  }
  const packageAvailable = input.packageAvailable;
  if (typeof packageAvailable !== 'boolean') {
    throw new Error('packageAvailable must be a boolean');
  }
  const callIntent = input.callIntent;
  if (callIntent === null || typeof callIntent !== 'object' || Array.isArray(callIntent)) {
    throw new Error('callIntent must be an object');
  }
  const resource = callIntent.resource;
  if (resource !== 'studies' && resource !== 'series' && resource !== 'instances') {
    throw new Error('callIntent.resource must be studes, series or instances');
  }
  if (packageAvailable) {
    return {
      fallback: false,
      transport: 'dicomm-mcp',
      resource,
      restPath: null
    };
  }
  return {
    fallback: true,
    transport: 'native-pacsclient',
    resource,
    restPath: '/' + resource
  };
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'orchestrationPacsTransport',
    description: 'Resolve the PACS transport for one call. Use dicomm-mcp when the package is available; fall back to native PACSClient with Orthanc REST paths /studies, /series or /instances only when the dicomm-mcp package is unavailable.',
    parameters: {
      type: 'object',
      properties: {
        packageAvailable: { type: 'boolean' },
        callIntent: {
          type: 'object',
          properties: {
            resource: { type: 'string', enum: ['studies', 'series', 'instances'] }
          },
          required: ['resource']
        }
      },
      required: ['packageAvailable', 'callIntent']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => resolvePacsRoute(args)
  });
}
