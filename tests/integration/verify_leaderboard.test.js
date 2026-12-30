
const express = require('express');
const request = require('supertest');
const router = require('../../src/routes/stats');


const userService = require('../../src/services/user-service');

jest.mock('../../src/services/user-service');
jest.mock('../../src/services/skip-service');
jest.mock('../../src/services/catalog');

const app = express();
app.use(express.json());
app.use('/api', router);


// arm108: the board rows come from getContributorBoard (segment
// store attribution) and the route masks IDs through
// formatContributorId. Rows carry a display name when known and no
// savedTime: per-contributor time saved cannot be computed
// honestly, so the field is gone.
// arm109: a row with no display name renders a friendly pseudonym
// from pseudonymFor instead of falling back to the truncated ID;
// partner identities keep name null (their class label shows).
userService.getContributorBoard.mockResolvedValue([
    { userId: "635f3e50a3bdada7483f6c2d", segments: 10, votes: 5, name: null },
    { userId: "aabbccddeeff112233445566", segments: 20, votes: 10, name: "Vic" }
]);
userService.formatContributorId.mockImplementation((id) => String(id).slice(0, 8) + '...');
userService.pseudonymFor.mockImplementation((id) => 'Pseudo' + String(id).slice(0, 4));

describe('GET /api/leaderboard', () => {
    it('should mask userIds', async () => {
        const res = await request(app).get('/api/leaderboard');
        console.log(JSON.stringify(res.body, null, 2));

        expect(res.status).toBe(200);
        // Default sort is segments, so the 20-segment row leads.
        expect(res.body.users[0].userId).toBe("aabbccdd...");
        expect(res.body.users[0].name).toBe("Vic");
        expect(res.body.users[1].userId).toBe("635f3e50...");
        expect(res.body.users[1].name).toBe("Pseudo635f");
        expect(res.body.users[0]).not.toHaveProperty('savedTime');
    });
});
