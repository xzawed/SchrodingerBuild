# M3-B 실측 예제

M3-B 실측(B1–B11)에서 개발 컨테이너 안의 디버그, 시험, 실행을 재는 예제다. 실측 때 가져오기(`sbuild.importCode`)로 보호된 새 클론에 넣는다. 재는 항목과 절차는 M3-B 설계 7장과 `scripts/e2e/README.md`의 M3-B 절에 있다.

- 의존성은 Go·Python·Rust가 M3-B 설계 7장, Node.js가 M5 언어 설계 4장(Vitest. `src/m3b-serve.ts`의 `node:http` 타입을 위해 `@types/node`도 둔다)을 따른다. Rust는 `Cargo.lock`, Go는 `go.sum`, Node.js는 `package-lock.json`을 커밋한다. 의존성을 바꾸면 그 언어의 개발 이미지 안에서 잠금 파일을 다시 만든다. Java는 M5 언어 설계 6장을 따른다. Maven에는 잠금 파일이 없으므로, 생명 주기 플러그인과 JUnit BOM의 판을 `pom.xml`에 고정한다.
- `.vscode/tasks.json`의 `m3b-print`는 하네스의 `canaryFixture`가 쓴 `terminal-canary.b64`를 풀어 찍는다. 작업 정의에는 canary가 없다. Python의 `m3b-serve`는 B2에서 포트를 연다.
- 디버그 단계(`debugRun`)는 `answer`에 42를 넣는 줄에서 멈춘다. 그 줄은 큐(`scripts/e2e/m3b/queue-*.json`)에 적는다.
