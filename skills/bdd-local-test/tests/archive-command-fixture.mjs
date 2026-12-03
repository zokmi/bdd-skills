import assert from 'node:assert/strict';

// Run the public command with its real parser and files when CLI transport is already covered.
export async function archiveCommandJson(t, command, args) {
  const output = t.mock.method(console, 'log', () => {});
  try {
    assert.equal(await command(args), 0);
    assert.equal(output.mock.callCount(), 1);
    return JSON.parse(output.mock.calls[0].arguments[0]);
  } finally {
    output.mock.restore();
  }
}
