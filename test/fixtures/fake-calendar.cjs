// A stand-in for Community Calendar's forum adapter
// (community-calendar/integrations/community-forum.cjs): the same
// initialize(context) -> { handle, start } shape, answering one route.
function initialize(context) {
  let started = false;
  return {
    async handle(req, res) {
      if (!req.url.startsWith('/public/calendar/')) return false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ calendar: true, base: context.PUBLIC_URL, started, hasHelpers: typeof context.pushToAccount === 'function' && typeof context.sendEmail === 'function' }));
      return true;
    },
    start() { started = true; },
  };
}
module.exports = { initialize };
