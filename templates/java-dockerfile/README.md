## When to use it

Use it for a Spring Boot web service that is built with Maven.

Don't use it as it is for Gradle, for Java without Spring Boot, or for a project with several Maven modules. Their build steps are different.

## What your project needs

- A `pom.xml` at the top of the repository, with the `spring-boot-maven-plugin` that Spring's own starter adds.
- Spring Boot 3.3 or newer. Older versions can't split the jar this way.
- The health page, which comes from Actuator:

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-actuator</artifactId>
</dependency>
```

## What to change

- **Java version:** change both `25`s, and keep `java.version` in your `pom.xml` at that version or lower.
- **Port:** if you set `server.port`, change `8080` in `EXPOSE` and in the health check.
- **Memory:** 75% for the heap leaves the rest for threads and libraries. Lower it if the container is stopped for using too much memory.
- **Kubernetes:** it ignores `HEALTHCHECK`, so set its own probes. See [Health Checks & Graceful Shutdown](/docs/devops/graceful-shutdown/overview).

## Build and run it

```bash
docker build -t my-app .
docker run --rm -p 8080:8080 --memory 512m my-app
```

Always set a memory limit. Java sizes its heap from it, and without one it uses the memory of the whole server.

The image build skips the tests, because they belong in CI, where a database can run next to them.

## When it stops

From Spring Boot 3.4, `docker stop` finishes open requests first. On 3.3, set `server.shutdown=graceful`. Spring waits up to 30 seconds, but Docker kills the container after 10. If you have slow requests, use `docker stop -t 35`.

Exit code 143 is normal: it means that Java stopped because it was asked to.
