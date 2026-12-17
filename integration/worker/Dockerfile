FROM maven:3.9-eclipse-temurin-21-alpine AS build
WORKDIR /app
COPY pom.xml .
RUN mvn -B -q dependency:go-offline
COPY src ./src
RUN mvn -B -q package -DskipTests

FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
COPY --from=build /app/target/integration-worker-1.0.0.jar ./app.jar
COPY --from=build /app/target/lib ./lib
EXPOSE 8080
ENTRYPOINT ["java", "-Xmx128m", "-cp", "app.jar:lib/*", "io.axoniq.swamp.TestWorker"]
