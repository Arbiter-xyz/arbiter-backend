import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {
  createTeam,
  addMember,
  removeMember,
  transferOwnership,
  requireTeamRole,
  TeamError,
} from '../src/teams.js';

function makeTeam(overrides = {}) {
  return {
    id: 'team-1',
    name: 'Test Team',
    ownerId: 'owner-1',
    members: [{ userId: 'owner-1', role: 'owner' }],
    ...overrides,
  };
}

test('createTeam creates a team with the creator as owner', async () => {
  const team = await createTeam({ name: 'Alpha', ownerId: 'user-1' });
  assert.equal(team.name, 'Alpha');
  assert.equal(team.ownerId, 'user-1');
  assert.ok(team.members.some((m) => m.userId === 'user-1' && m.role === 'owner'));
});

test('addMember adds members per role', async () => {
  const team = makeTeam();
  await addMember(team.id, 'owner-1', 'user-2', 'member');
  await addMember(team.id, 'owner-1', 'user-3', 'admin');
  const updated = await requireTeamRole(team.id, 'owner-1', 'owner');
  assert.ok(updated.members.some((m) => m.userId === 'user-2' && m.role === 'member'));
  assert.ok(updated.members.some((m) => m.userId === 'user-3' && m.role === 'admin'));
});

test('removeMember removes a member', async () => {
  const team = makeTeam({
    members: [
      { userId: 'owner-1', role: 'owner' },
      { userId: 'user-2', role: 'member' },
    ],
  });
  await removeMember(team.id, 'owner-1', 'user-2');
  const updated = await requireTeamRole(team.id, 'owner-1', 'owner');
  assert.ok(!updated.members.some((m) => m.userId === 'user-2'));
});

test('a member cannot add other members', async () => {
  const team = makeTeam({
    members: [
      { userId: 'owner-1', role: 'owner' },
      { userId: 'user-2', role: 'member' },
    ],
  });
  await assert.rejects(
    () => addMember(team.id, 'user-2', 'user-3', 'member'),
    (err) => err instanceof TeamError && err.status === 403,
  );
});

test('an admin cannot add admins', async () => {
  const team = makeTeam({
    members: [
      { userId: 'owner-1', role: 'owner' },
      { userId: 'user-2', role: 'admin' },
    ],
  });
  await assert.rejects(
    () => addMember(team.id, 'user-2', 'user-3', 'admin'),
    (err) => err instanceof TeamError && err.status === 403,
  );
});

test('team member caps are enforced', async () => {
  const members = [{ userId: 'owner-1', role: 'owner' }];
  for (let i = 0; i < 100; i += 1) {
    members.push({ userId: `user-${i}`, role: 'member' });
  }
  const team = makeTeam({ members });
  await assert.rejects(
    () => addMember(team.id, 'owner-1', 'overflow-user', 'member'),
    (err) => err instanceof TeamError,
  );
});

test('non-members get a 404 from requireTeamRole', async () => {
  const team = makeTeam();
  await assert.rejects(
    () => requireTeamRole(team.id, 'stranger', 'member'),
    (err) => err instanceof TeamError && err.status === 404,
  );
});

test('ownership transfer moves the owner role', async () => {
  const team = makeTeam({
    members: [
      { userId: 'owner-1', role: 'owner' },
      { userId: 'user-2', role: 'admin' },
    ],
  });
  await transferOwnership(team.id, 'owner-1', 'user-2');
  const updated = await requireTeamRole(team.id, 'user-2', 'owner');
  assert.equal(updated.ownerId, 'user-2');
  assert.ok(updated.members.some((m) => m.userId === 'user-2' && m.role === 'owner'));
});

test('GET /teams/:teamId/questions enforces team authorization', async () => {
  const team = makeTeam({
    members: [
      { userId: 'owner-1', role: 'owner' },
      { userId: 'user-2', role: 'member' },
    ],
  });
  const app = express();
  app.get('/teams/:teamId/questions', async (req, res) => {
    try {
      await requireTeamRole(req.params.teamId, req.headers['x-user-id'], 'member');
      res.json({ questions: [] });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  const server = app.listen(0);
  const { port } = server.address();
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/teams/${team.id}/questions`, {
      headers: { 'x-user-id': 'user-2' },
    });
    assert.equal(ok.status, 200);

    const forbidden = await fetch(`http://127.0.0.1:${port}/teams/${team.id}/questions`, {
      headers: { 'x-user-id': 'stranger' },
    });
    assert.equal(forbidden.status, 404);
  } finally {
    server.close();
  }
});
