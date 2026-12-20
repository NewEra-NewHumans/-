(root => {
  root.BAM_CHANNEL = 'dev';
  root.BAM_AUTOLOG = false;
  root.BAM_HELPER_PORT = root.BAM_HELPER_PORT || 19773;
  root.BAM_AI_PORT = root.BAM_AI_PORT || 19774;
  root.BAM_HELPER_ORIGIN = root.BAM_HELPER_ORIGIN || `http://127.0.0.1:${root.BAM_HELPER_PORT}`;
  root.BAM_AI_ORIGIN = root.BAM_AI_ORIGIN || `http://127.0.0.1:${root.BAM_AI_PORT}`;
  root.BAM_INSTANCE_LABEL = root.BAM_INSTANCE_LABEL || '';
})(typeof window !== 'undefined' ? window : globalThis);
