// Detached Node fixtures need the same /tmp mapping as the Vitest process.
import { register } from 'node:module';

const loader = `
  export async function resolve(name, context, next) {
    if (name !== './temporary-base.ts') return next(name, context);
    const policy = new URL(name, context.parentURL).href;
    const code = [
      'export * from ' + JSON.stringify(policy),
      'import { temporaryParent as parent } from ' + JSON.stringify(policy),
      "export const temporaryParent = env => parent(env, '/fixture-tmpfs')",
    ].join(';');
    return { url: 'data:text/javascript,' + encodeURIComponent(code), shortCircuit: true };
  }
`;
register('data:text/javascript,' + encodeURIComponent(loader));
