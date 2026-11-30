type LoaderOptions = { root: string; projectId?: string };
type LoaderContext = {
  cacheable?(): void;
  mode?: string;
  callback(error: unknown, source?: string, inputMap?: unknown): void;
  resourceQuery?: string;
  resourcePath: string;
  getOptions?(): LoaderOptions;
  query: LoaderOptions;
};
// This sibling is the compiled output of source-runtime.mts in the generated launcher.
const { transformSource } = require('./source-runtime.cjs') as typeof import('./source-runtime.ts');
module.exports = function pikoSourceLoader(this: LoaderContext, source: string, inputMap: unknown) {
  this.cacheable?.();
  if (this.mode === 'production' || process.env.NODE_ENV === 'production')
    return this.callback(null, source, inputMap);
  const query = new URLSearchParams((this.resourceQuery || '').replace(/^\?/, ''));
  // Vue-loader re-reads the SFC for template subrequests; instrument those too.
  if (query.has('type') && query.get('type') !== 'template')
    return this.callback(null, source, inputMap);
  try {
    const options = this.getOptions ? this.getOptions() : this.query;
    const result = transformSource(source, this.resourcePath, options.root, options.projectId);
    this.callback(
      null,
      result?.code || source,
      result ? JSON.parse(result.map.toString()) : inputMap,
    );
  } catch (error) {
    this.callback(error);
  }
};
