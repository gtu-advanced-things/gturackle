// Run against an isolated database: creates/drops JDBC_PROTOCOL_PROBE.
import java.sql.*;
import java.util.*;
import java.nio.file.*;
public class JdbcProtocolTest {
 public static void main(String[] args) throws Exception {
  Properties p=new Properties();
  try(var in=Files.newInputStream(Path.of(args[1]))){p.load(in);}
  if(p.containsKey("password_base64")){p.setProperty("password", new String(Base64.getDecoder().decode(p.getProperty("password_base64")),java.nio.charset.StandardCharsets.UTF_8));p.remove("password_base64");}
  p.setProperty("oracle.net.CONNECT_TIMEOUT","4000");p.setProperty("oracle.jdbc.ReadTimeout","8000");
  try(Connection c=DriverManager.getConnection(args[0],p)) {
   System.out.println("DRIVER "+c.getMetaData().getDriverVersion());
   if(!c.isValid(5))throw new Exception("connection validation failed");
   c.setAutoCommit(false);
   try(Statement s=c.createStatement()) {
    try(ResultSet r=s.executeQuery("select user, 42 as n, 'თბილისი' as txt from dual")) {
     if(!r.next() || !r.getString(1).equals(p.getProperty("user").toUpperCase(Locale.ROOT)) || r.getInt(2)!=42 || !r.getString(3).equals("თბილისი") || r.next())throw new Exception("scalar query mismatch");
    }
    System.out.println("PASS scalar and Unicode");
    try(ResultSet r=s.executeQuery("select dummy from dual where 1=0")){if(r.next())throw new Exception("nonempty empty result");}
    System.out.println("PASS empty query");
    try{s.executeUpdate("drop table jdbc_protocol_probe");}catch(SQLException e){if(e.getErrorCode()!=942)throw e;}
    s.executeUpdate("create table jdbc_protocol_probe(id number primary key, note varchar2(100))");
    try(PreparedStatement i=c.prepareStatement("insert into jdbc_protocol_probe(id,note) values (?,?)")){
     for(int n=1;n<=25;n++){i.setInt(1,n);i.setString(2,"row "+n);if(i.executeUpdate()!=1)throw new Exception("insert rowcount");}
    }
    System.out.println("PASS prepared inserts");
    c.commit();
    s.setFetchSize(3);
    try(ResultSet r=s.executeQuery("select id,note from jdbc_protocol_probe order by id")){
     for(int n=1;n<=25;n++){if(!r.next() || r.getInt(1)!=n || !r.getString(2).equals("row "+n))throw new Exception("fetch mismatch "+n);}
     if(r.next())throw new Exception("extra row");
    }
    System.out.println("PASS multiple fetch batches");
    s.executeUpdate("insert into jdbc_protocol_probe values (99,'rollback')");c.rollback();
    try(ResultSet r=s.executeQuery("select count(*) from jdbc_protocol_probe")){if(!r.next() || r.getInt(1)!=25)throw new Exception("rollback failed");}
    System.out.println("PASS commit and rollback");
    try{s.executeQuery("select * from jdbc_nonexistent_table");throw new Exception("missing error");}catch(SQLException e){if(e.getErrorCode()!=942)throw e;}
    s.executeUpdate("drop table jdbc_protocol_probe");
    System.out.println("PASS error handling and cleanup");
   }
  }
  p.setProperty("password","deliberately-incorrect-password");
  try(Connection c=DriverManager.getConnection(args[0],p)){throw new Exception("bad password accepted");}
  catch(SQLException e){if(e.getErrorCode()!=1017)throw e;}
  System.out.println("PASS wrong password rejected");
 }
}
