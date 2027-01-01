FROM eclipse-temurin:21-jdk-noble@sha256:94b1944cddd1829ecf6adec6f7b0dd9eb8727320d91309cf053ee9429baf5630
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini procps \
 && rm -rf /var/lib/apt/lists/*
# Maven 3.9 only, not the Maven image: the JDK follows the Temurin digest, and Maven's entrypoint and MAVEN_CONFIG
# stay out (M5 language design 6). Ubuntu's Maven 3.8 ignores maven.compiler.release with its default plugins.
COPY --from=maven:3.9.16-eclipse-temurin-21-noble@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320 /usr/share/maven /usr/share/maven
RUN ln -s /usr/share/maven/bin/mvn /usr/bin/mvn
# The JDK is on PATH only through ENV; a login shell that resets PATH still finds it (M5 language design 3.3).
RUN printf 'export PATH="/opt/java/openjdk/bin:$PATH"\n' > /etc/profile.d/sbuild-java.sh
COPY common/sbuild-watch /usr/local/bin/sbuild-watch
RUN chmod 0755 /usr/local/bin/sbuild-watch && mkdir -p /run/sbuild /repo /workspace
# Everything written at run time must land on tmpfs (/workspace, /root, /tmp, /run/sbuild).
# Maven's split local repository keeps downloads in /root/.m2/repository/cached (the cache volume) and the project's
# own `mvn install` output in installed/ (tmpfs), so the volume only ever gets what was downloaded (design 3.6).
ENV HOME=/root MAVEN_ARGS=-Daether.enhancedLocalRepository.split=true
LABEL io.sbuild.dev-image=1 io.sbuild.lang=java
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/sbuild-watch"]
