package m3b;

public final class App {
  static int compute() {
    return 6 * 7;
  }

  public static void main(String[] args) {
    int answer = compute();
    System.out.println("answer=" + answer);
  }

  private App() {}
}
