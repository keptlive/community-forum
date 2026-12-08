// Polis's own page for a topic (/alpha/<id>). nginx adds this script, and a
// style that hides the topic's results ("See results" and the opinion map);
// they show again unless the admin has hidden results for this topic. They
// stay hidden if the forum can't be asked.
(function () {
  var gate = document.getElementById('forum-results-gate');
  var z = location.pathname.split('/')[2];
  if (!gate || !z) return;
  fetch('/public/topic-switches?z=' + encodeURIComponent(z))
    .then(function (r) { return r.json(); })
    .then(function (s) { if (s.results !== false) gate.remove(); })
    .catch(function () {});
})();
