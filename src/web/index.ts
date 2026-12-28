// Server entry (`npm start`): serves the web app on port 3000. Routes and
// rendering live in app.ts; this file only binds it to a port.

import { serve } from '@hono/node-server';
import { createApp } from './app.ts';

const port = 3000;
serve({ fetch: createApp().fetch, port }, (info) => {
  console.log(`local-food web app listening on http://localhost:${info.port}`);
});
