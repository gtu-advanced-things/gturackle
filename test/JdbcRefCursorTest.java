// Isolated APP schema only; no persistent objects are created.
import java.sql.*;
import java.util.*;
import java.nio.file.*;
public class JdbcRefCursorTest {
 public static void main(String[] args) throws Exception {
  Properties p=new Properties();try(var in=Files.newInputStream(Path.of(args[1]))){p.load(in);}
  p.setProperty("oracle.jdbc.ReadTimeout","8000");
  try(Connection c=DriverManager.getConnection(args[0],p);
      CallableStatement s=c.prepareCall("begin open ? for select 42 n, 'cursor' note from dual;end;")) {
   s.registerOutParameter(1,oracle.jdbc.OracleTypes.CURSOR);s.execute();
   try(ResultSet r=(ResultSet)s.getObject(1)){
    if(!r.next()||r.getInt(1)!=42||!r.getString(2).equals("cursor")||r.next())throw new Exception("REF CURSOR rows differ");
    if(!r.getMetaData().getColumnName(1).equals("N"))throw new Exception("REF CURSOR metadata differs");
   }
   System.out.println("PASS JDBC REF CURSOR rows and metadata "+c.getMetaData().getDriverVersion());
   try(Statement ddl=c.createStatement()){
    ddl.execute("create procedure jdbc_cursor_probe(c out sys_refcursor) is begin open c for select 99 n from dual;end;");
    try(CallableStatement call=c.prepareCall("begin jdbc_cursor_probe(?);end;")){
     call.registerOutParameter(1,oracle.jdbc.OracleTypes.CURSOR);call.execute();
     try(ResultSet r=(ResultSet)call.getObject(1)){
      if(!r.next()||r.getInt(1)!=99||r.next())throw new Exception("procedure REF CURSOR differs");
     }
     System.out.println("PASS stored procedure JDBC REF CURSOR");
    }finally{ddl.execute("drop procedure jdbc_cursor_probe");}
   }
  }
 }
}
