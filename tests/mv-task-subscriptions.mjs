import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as settle} from "node:timers/promises";
import {createMVTasks} from "../src/videoreplicator/static/mv-tasks.js";

// mv-tasks reads through http.js's api(); each test answers at fetch with what api() resolves to.
let answer;
globalThis.fetch = async (url, options) => {
  const value = await answer(url.replace(/^\/api/, ""), options);
  return new Response(value === undefined ? "" : JSON.stringify(value));
};

test("board subscriptions ignore superseded reads, retry failures and stop on reset", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  const requests = [];
  answer = path => {
    const read = Promise.withResolvers();
    requests.push({path, ...read});
    return read.promise;
  };
  let channel;
  globalThis.BroadcastChannel = class { constructor() { channel = this; } };
  const tasks = createMVTasks(() => "record", () => {});
  const jobs = [], errors = [];
  const options = {
    isCurrentRoute:() => true, active:() => true, syncOperations() {},
    renderJobs:value => jobs.push(value), showRefreshError:error => errors.push(error.message),
    refreshSnapshot() {}
  };
  const operations = "/mv/records/record/operations";
  const start = version => tasks.watch("record", "/version/" + version, options);
  const refresh = start(1);
  channel.onmessage({data:"another-record"});
  assert.equal(requests.length, 0);
  const first = refresh();
  window.dispatchEvent(new Event("focus"));
  channel.onmessage({data:"record"});
  const [oldVideos, oldOps, priorVideos, latestOps, latestVideos] = requests.splice(0);
  assert.deepEqual([oldVideos.path, oldOps.path, priorVideos.path, latestOps.path, latestVideos.path],
    ["/version/1/videos", operations, "/version/1/videos", operations, "/version/1/videos"]);
  latestOps.resolve({version:"current"});
  latestVideos.resolve("current");
  await settle();
  oldOps.resolve({version:"obsolete"});
  oldVideos.resolve("obsolete");
  priorVideos.reject(Error("obsolete"));
  await first;
  await settle();
  assert.deepEqual(tasks.states, {version:"current"});
  assert.deepEqual(jobs, ["current"]);
  assert.deepEqual(errors, []);

  t.mock.timers.tick(2000);
  assert.deepEqual(requests.map(row => row.path), [operations]);
  requests.shift().reject(Error("transient"));
  await settle();
  assert.deepEqual(tasks.states, {version:"current"});
  t.mock.timers.tick(1000);
  assert.deepEqual(requests.map(row => row.path), ["/version/1/videos"]);
  requests.shift().reject(Error("video read failed"));
  await settle();
  assert.deepEqual(errors, ["video read failed"]);
  t.mock.timers.tick(3000);
  assert.deepEqual(requests.map(row => row.path), [operations, "/version/1/videos"]);
  const pending = requests.splice(0);
  const next = start(2);
  const nextRead = next();
  assert.deepEqual(requests.map(row => row.path), ["/version/2/videos"]);
  requests.shift().resolve("new board");
  await nextRead;
  pending.forEach(row => row.resolve("old board"));
  await refresh();
  await settle();
  assert.deepEqual(jobs, ["current", "new board"]);
  assert.deepEqual(tasks.states, {version:"current"});
  tasks.reset();
  window.dispatchEvent(new Event("focus"));
  t.mock.timers.tick(10000);
  assert.deepEqual(requests, []);
  assert.deepEqual(tasks.states, {});
});

test("a focus and visibility pair shares reads, and a departed owner's submit cannot poll the new record", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  globalThis.BroadcastChannel = class { postMessage() {} };
  const reads = [];
  const post = Promise.withResolvers();
  answer = (path, options) => {
    if (options?.method === "POST") return post.promise;
    reads.push(path);
    return Promise.resolve({});
  };
  let owner = "first";
  const tasks = createMVTasks(() => owner, () => {});
  const handlers = {isCurrentRoute:() => true, active:() => true, syncOperations() {}, renderJobs() {}};
  tasks.watch(owner, "/one", handlers);
  const pending = tasks.submit("/one/rewrite", {}, "");
  tasks.reset();
  owner = "second";
  tasks.watch(owner, "/two", handlers);
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  const activation = reads.splice(0);
  post.resolve({});
  await pending;
  await settle();
  assert.deepEqual({activation, afterOldSubmit:reads}, {
    activation:["/mv/records/second/operations", "/two/videos"], afterOldSubmit:[]
  });
  tasks.reset();
});
