# Build stage: Maven and the full JDK
FROM maven:3.10.3-eclipse-temurin-25-noble AS build
WORKDIR /src
COPY . .
# The cache mount keeps downloaded libraries between builds
RUN --mount=type=cache,target=/root/.m2 mvn -B -ntp -DskipTests package
# Split the jar, so an image with new code shares its library layers with the last one
RUN mv target/*.jar app.jar \
  && java -Djarmode=tools -jar app.jar extract --layers --destination /layers

# Final image: only the Java runtime and your app
FROM eclipse-temurin:25-jre-noble
WORKDIR /app
COPY --from=build /layers/dependencies/ ./
COPY --from=build /layers/spring-boot-loader/ ./
COPY --from=build /layers/snapshot-dependencies/ ./
COPY --from=build /layers/application/ ./

# The image's own ubuntu user, which can't change the files above.
# As a number, because Kubernetes can't tell from a name that it isn't root.
USER 1000:1000
EXPOSE 8080

# There is no curl in this image, so bash asks for the health page itself
HEALTHCHECK --interval=30s --timeout=3s --start-period=60s --start-interval=1s \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /actuator/health HTTP/1.0\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200'"]

# By default, Java uses only a quarter of the container's memory for the heap.
# When memory runs out, stop, so that the container is restarted.
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-XX:+ExitOnOutOfMemoryError", "-jar", "app.jar"]
