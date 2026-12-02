/**
 * The parsers, tested on real payload shapes. X regressed `legacy` into `core`
 * for profiles (2026); these pin both.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findAll, userProfile, tweetDict, placeTrends, notificationDict } from '../src/x/parse.ts';

test('findAll collects a key depth-first', () => {
    const obj = { a: { b: [{ c: 1 }, { c: 2 }] } };
    assert.deepEqual(findAll(obj, 'c').sort(), [1, 2]);
    assert.equal(findAll(obj, 'c', true)[0], 1);
});

test('userProfile reads the new core/relationship_counts shape', () => {
    const raw = {
        rest_id: '4398626122',
        core: { name: 'OpenAI', screen_name: 'OpenAI', created_at: 'Sun Dec 06 22:51:08 +0000 2015' },
        relationship_counts: { followers: 5577955, following: 4 },
        tweet_counts: { tweets: 2283 },
        profile_bio: { description: 'OpenAI mission' },
    };
    const p = userProfile(raw);
    assert.equal(p.name, 'OpenAI');
    assert.equal(p.screen_name, 'OpenAI');
    assert.equal(p.followers, 5577955);
    assert.equal(p.following, 4);
    assert.equal(p.tweets_count, 2283);
    assert.equal(p.description, 'OpenAI mission');
});

test('userProfile still reads the old legacy shape', () => {
    const raw = {
        rest_id: '1',
        legacy: { name: 'Jack', screen_name: 'jack', followers_count: 10, friends_count: 2, statuses_count: 5, description: 'x' },
    };
    const p = userProfile(raw);
    assert.equal(p.name, 'Jack');
    assert.equal(p.followers, 10);
    assert.equal(p.tweets_count, 5);
});

test('tweetDict reads text, author and counts', () => {
    const raw = {
        rest_id: '20',
        legacy: { full_text: 'just setting up my twttr', created_at: 'Tue Mar 21 20:50:14 +0000 2006', favorite_count: 325201, retweet_count: 126225, reply_count: 19265, in_reply_to_status_id_str: null },
        core: { user_results: { result: { rest_id: '12', core: { name: 'jack', screen_name: 'jack' } } } },
    };
    const t = tweetDict(raw);
    assert.equal(t.id, '20');
    assert.equal(t.text, 'just setting up my twttr');
    assert.equal(t.user.screen_name, 'jack');
    assert.equal(t.favorite_count, 325201);
    assert.equal(t.is_reply, false);
});

test('placeTrends assigns rank and nulls a missing volume', () => {
    const t = placeTrends([{ trends: [{ name: 'A', tweet_volume: 5 }, { name: 'B', tweet_volume: null }] }]);
    assert.deepEqual(t, [
        { rank: 1, name: 'A', tweet_count: 5 },
        { rank: 2, name: 'B', tweet_count: null },
    ]);
});

test('notificationDict stringifies an object message and reads the actor', () => {
    const n = {
        id: 'GB0',
        icon: { id: 'favorite_icon' },
        message: { text: 'liked your post' },
        timestamp_ms: 123,
        template: { aggregateUserActionsV1: { fromUsers: [{ user: { id: '9' } }], targetObjects: [{ tweet: { id: '77' } }] } },
    };
    const d = notificationDict(n);
    assert.equal(d.kind, 'favorite_icon');
    assert.equal(d.message, 'liked your post');
    assert.equal(d.from_user.id, '9');
    assert.equal(d.tweet_id, '77');
});
