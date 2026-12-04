import { Plugin } from '@opencode/plugin';

import { installSubagentSync } from '../sync/plugin';

export default Plugin.define({
  id: 'cervart.subagent-sync',
  setup: installSubagentSync,
});
