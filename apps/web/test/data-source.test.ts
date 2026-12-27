import { describe, expect, it } from 'vitest';

import { chooseDataSource } from '../src/data/source';

describe('choosing the data source', () => {
  it('a production build reads the coordinator at its own origin, with no setting needed', () => {
    // The deploy workflows (#18) set no coordinator address: the app and the API share one origin.
    expect(
      chooseDataSource({ mode: 'production', coordinatorUrl: undefined, origin: 'https://consort.example' }),
    ).toEqual({ kind: 'coordinator', baseUrl: 'https://consort.example' });
  });

  it('a production build never calls another origin, even if one is set', () => {
    // The coordinator sends no CORS headers, so a request to another origin could never work.
    expect(
      chooseDataSource({
        mode: 'production',
        coordinatorUrl: 'https://api.elsewhere.example',
        origin: 'https://consort.example',
      }),
    ).toEqual({ kind: 'coordinator', baseUrl: 'https://consort.example' });
  });

  it('the dev server uses the fixtures, or its own origin when proxying to a coordinator', () => {
    expect(
      chooseDataSource({ mode: 'development', coordinatorUrl: undefined, origin: 'http://localhost:5173' }),
    ).toEqual({ kind: 'fixture' });
    expect(
      chooseDataSource({
        mode: 'development',
        coordinatorUrl: 'http://localhost:8787',
        origin: 'http://localhost:5173',
      }),
    ).toEqual({ kind: 'coordinator', baseUrl: 'http://localhost:5173' });
  });

  it('a page without a web origin has no coordinator to reach', () => {
    expect(chooseDataSource({ mode: 'production', coordinatorUrl: undefined, origin: 'null' })).toEqual({
      kind: 'unavailable',
    });
    expect(chooseDataSource({ mode: 'production', coordinatorUrl: undefined, origin: undefined })).toEqual({
      kind: 'unavailable',
    });
  });
});
