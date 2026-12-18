'use strict';

const http = require('node:http');

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (secondsFromNow) =>
  `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(Date.now() / 1000) + secondsFromNow })}.sig`;

/**
 * Fake Koolnova cloud. Changes requested with PATCH are applied on the next GET of the zones
 * (unless `lagReads` is set), like the real cloud, which follows the control unit with a delay.
 */
class MockKoolnova {
  constructor({ username = 'user@example.com', password = 'secret-password' } = {}) {
    this.username = username;
    this.password = password;
    this.userAgentPrefix = 'homebridge-koolnova/';
    this.calls = { login: 0, refresh: 0, projects: 0, zones: 0 };
    this.loginBodies = [];
    this.patches = [];
    this.queued = [];
    this.lagReads = 0;
    this.down = false;
    this.unauthorizedOnce = false;
    this.throttleOnce = false;
    this.accessTtl = 3600;
    this.acceptEmailOnly = false;
    this.failingProjects = new Set(); // project ids whose zones answer HTTP 500
    this.emptyProjects = new Set(); // project ids whose zones answer an empty list
    this.projects = [
      {
        id: 101,
        name: 'Home',
        topic: { id: 9001 },
        unit: { id: 9001, mode: '4', is_stop: false, is_online: true, last_sync: '2026-01-01T00:00:00Z' },
        zones: [
          {
            id: 1,
            name: 'Living room',
            status: '03',
            temperature: 21.5,
            setpoint_temperature: 22,
            humidity: null,
            speed: '4',
          },
          {
            id: 2,
            name: 'Bedroom',
            status: '03',
            temperature: 20,
            setpoint_temperature: 21,
            humidity: null,
            speed: '4',
          },
          {
            id: 3,
            name: 'Office',
            status: '02',
            temperature: 19.5,
            setpoint_temperature: 20.5,
            humidity: 45,
            speed: '4',
          },
        ],
      },
    ];
  }

  project(id) {
    return this.projects.find((p) => String(p.id) === String(id));
  }

  zone(id) {
    for (const project of this.projects) {
      const zone = project.zones.find((z) => z.id === Number(id));
      if (zone) {
        return zone;
      }
    }
    return undefined;
  }

  async start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseUrl = `http://127.0.0.1:${this.server.address().port}`;
    return this;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  handle(req, res) {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (this.down) {
        res.destroy();
        return;
      }
      if (!String(req.headers['user-agent']).startsWith(this.userAgentPrefix)) {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html>Not found</html>');
        return;
      }
      const body = raw ? JSON.parse(raw) : null;
      const url = new URL(req.url, 'http://localhost');
      this.route(req, res, url, body);
    });
  }

  route(req, res, url, body) {
    const p = url.pathname;
    if (p === '/auth/v2/login/' && req.method === 'POST') {
      this.calls.login++;
      this.loginBodies.push(Object.keys(body).sort().join(','));
      const user = this.acceptEmailOnly ? body.email : body.username;
      if (user !== this.username || body.password !== this.password) {
        return this.send(res, 400, { non_field_errors: ['Unable to log in.'] });
      }
      return this.send(res, 200, { access_token: jwt(this.accessTtl), refresh_token: jwt(86400), user: {} });
    }
    if (p === '/auth/v2/token/refresh/' && req.method === 'POST') {
      this.calls.refresh++;
      return this.send(res, 200, { access: jwt(this.accessTtl) });
    }
    if (!/^Bearer \S+/.test(req.headers.authorization || '')) {
      return this.send(res, 401, { detail: 'Authentication credentials were not provided.' });
    }
    if (this.unauthorizedOnce) {
      this.unauthorizedOnce = false;
      return this.send(res, 401, { detail: 'Token expired' });
    }
    if (this.throttleOnce) {
      this.throttleOnce = false;
      return this.send(res, 429, { detail: 'Slow down' }, { 'Retry-After': '1' });
    }
    if (p === '/projects/' && req.method === 'GET') {
      this.calls.projects++;
      const all = this.projects.map(({ id, name, topic }) => ({ id, name, topic }));
      const page = Number(url.searchParams.get('page')) || 1;
      const size = this.projectsPageSize || Number(url.searchParams.get('page_size')) || 50;
      const lastPage = Math.max(1, Math.ceil(all.length / size));
      const data = all.slice((page - 1) * size, page * size);
      return this.send(res, 200, { lastPage, currentPage: page, perPage: size, total: all.length, data });
    }
    if (p === '/topics/sensors/' && req.method === 'GET') {
      this.calls.zones++;
      if (this.lagReads > 0) {
        this.lagReads--;
      } else {
        this.queued.splice(0).forEach((apply) => apply());
      }
      const project = this.project(url.searchParams.get('project_id'));
      if (project && this.failingProjects.has(project.id)) {
        return this.send(res, 500, { detail: 'Server error' });
      }
      if (!project || this.emptyProjects.has(project.id)) {
        return this.send(res, 200, { lastPage: 1, currentPage: 1, data: [] });
      }
      const data = project.zones.map((zone) => ({
        ...zone,
        is_removed: false,
        topic_info: { ...project.unit },
      }));
      return this.send(res, 200, { lastPage: 1, currentPage: 1, perPage: 50, total: data.length, data });
    }
    const zoneMatch = p.match(/^\/topics\/sensors\/(\d+)\/$/);
    if (zoneMatch && req.method === 'PATCH') {
      const zone = this.zone(zoneMatch[1]);
      if (!zone) {
        return this.send(res, 404, { detail: 'Not found.' });
      }
      this.patches.push({ zone: zone.id, ...body });
      this.queued.push(() => {
        if (body.speed !== undefined) {
          // The fan speed is shared by the installation.
          const project = this.projects.find((pr) => pr.zones.includes(zone));
          project.zones.forEach((z) => (z.speed = body.speed));
        }
        Object.assign(zone, body);
      });
      return this.send(res, 200, zone);
    }
    const unitMatch = p.match(/^\/topics\/(\d+)\/$/);
    if (unitMatch && req.method === 'PATCH') {
      const project = this.projects.find((pr) => String(pr.unit.id) === unitMatch[1]);
      if (!project) {
        return this.send(res, 404, { detail: 'Not found.' });
      }
      this.patches.push({ unit: project.unit.id, ...body });
      this.queued.push(() => Object.assign(project.unit, body));
      return this.send(res, 200, project.unit);
    }
    return this.send(res, 404, { detail: 'Not found.' });
  }
}

module.exports = { MockKoolnova, jwt };
