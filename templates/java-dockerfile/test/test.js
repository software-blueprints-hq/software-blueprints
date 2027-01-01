// Runs inside a project the CLI has just installed this template into.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { docker, dockerReady, fail, run, sleep, write, waitHealthy } = require('../../../scripts/template-helpers');

if (!dockerReady('image')) process.exit(0);

// The Actuator dependency is the one the page shows.
const readme = fs.readFileSync(path.resolve(__dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const actuator = readme.match(/```xml\n([\s\S]*?)```/)[1];
write('pom.xml', `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>4.2.1</version>
    <relativePath/>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>sample</artifactId>
  <version>1.0.0</version>
  <properties><java.version>25</java.version></properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-webmvc</artifactId>
    </dependency>
    ${actuator}
  </dependencies>
  <build><plugins><plugin>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-maven-plugin</artifactId>
  </plugin></plugins></build>
</project>
`);
const source = (greeting) => `package com.example;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class App {
  public static void main(String[] args) { SpringApplication.run(App.class, args); }

  @GetMapping("/") String hello() { return "${greeting}"; }

  @GetMapping("/heap") long heap() { return Runtime.getRuntime().maxMemory() / 1_000_000; }

  @GetMapping("/slow") String slow() throws InterruptedException { Thread.sleep(3000); return "finished"; }
}
`;
write('src/main/java/com/example/App.java', source('hello'));
write('.env', 'SECRET=1\n');
write('target/old.jar', 'x\n');

const name = `sb-java-dockerfile-${process.pid}`;
const build = (...args) => run('docker', ['build', '-q', ...args, '.'], { env: { ...process.env, DOCKER_BUILDKIT: '1' } });
const layers = (image) => JSON.parse(docker('image', 'inspect', '-f', '{{json .RootFS.Layers}}', image));
(async () => {
  try {
    build('-t', name);
    console.log('build ok');
    build('--target', 'build', '-t', `${name}-build`);
    const copied = docker('run', '--rm', `${name}-build`, 'ls', '-A', '/src', '/src/target').split('\n');
    for (const f of ['.env', 'old.jar', 'Dockerfile']) assert(!copied.includes(f), `.dockerignore must keep ${f} out`);
    console.log('dockerignore ok');

    docker('run', '-d', '--name', name, '--memory', '512m', '-p', '127.0.0.1::8080', name);
    await waitHealthy(name);
    const check = JSON.parse(docker('inspect', '-f', '{{json .Config.Healthcheck.Test}}', name)).slice(1);
    assert.notStrictEqual(spawnSync('docker', ['run', '--rm', '--entrypoint', check[0], name, ...check.slice(1)]).status, 0, 'the check must fail when no server runs');
    console.log('health check ok');

    const url = `http://${docker('port', name, '8080').split('\n')[0]}`;
    const get = async (p) => (await fetch(url + p)).text();
    assert.strictEqual(await get('/'), 'hello');
    const heap = Number(await get('/heap'));
    assert(heap > 340 && heap < 410, `the heap is ${heap} MB of 512 MiB`);
    console.log('memory ok');

    assert.strictEqual(docker('exec', name, 'id', '-un'), 'ubuntu');
    assert.notStrictEqual(spawnSync('docker', ['exec', name, 'touch', '/app/x']).status, 0, 'the app must not change its own files');
    assert.notStrictEqual(spawnSync('docker', ['exec', name, 'sh', '-c', 'command -v mvn || command -v javac']).status, 0, 'no build tools');
    console.log('user and contents ok');

    // A code change must leave every layer but the last one as it was
    write('src/main/java/com/example/App.java', source('changed'));
    build('-t', `${name}-2`);
    const [before, after] = [layers(name), layers(`${name}-2`)];
    assert.deepStrictEqual(after.slice(0, -1), before.slice(0, -1), 'library layers must be shared');
    assert.notStrictEqual(after.at(-1), before.at(-1));
    console.log('layers ok');

    const open = get('/slow');
    await sleep(500);
    docker('stop', '-t', '10', name);
    assert.strictEqual(await open, 'finished', 'an open request must finish');
    assert.strictEqual(docker('inspect', '-f', '{{.State.ExitCode}}', name), '143');
    console.log('clean stop ok');
  } finally {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    spawnSync('docker', ['rmi', '-f', name, `${name}-2`, `${name}-build`], { stdio: 'ignore' });
  }
})().catch(fail);
