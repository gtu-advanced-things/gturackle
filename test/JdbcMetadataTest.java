// Isolated database only: creates and drops JDBC_META_* objects.
import java.sql.*;
import java.util.*;
import java.nio.file.*;
public class JdbcMetadataTest {
 static void require(boolean yes,String message)throws Exception{if(!yes)throw new Exception(message);}
 static Set<String> values(ResultSet rows,String column)throws Exception{try(rows){Set<String> result=new HashSet<>();while(rows.next())result.add(rows.getString(column));return result;}}
 public static void main(String[] args)throws Exception{
  Properties p=new Properties();try(var in=Files.newInputStream(Path.of(args[1]))){p.load(in);}
  p.setProperty("oracle.jdbc.ReadTimeout","8000");
  try(Connection c=DriverManager.getConnection(args[0],p);Statement s=c.createStatement()){
   String owner=c.getMetaData().getUserName().toUpperCase(Locale.ROOT);
   s.execute("create table jdbc_meta_parent(id number primary key,note varchar2(100))");
   try{
    s.execute("create table jdbc_meta_child(id number primary key,parent_id number references jdbc_meta_parent(id))");
    s.execute("create index jdbc_meta_note_idx on jdbc_meta_parent(note)");
    s.execute("create procedure jdbc_meta_proc(a in number,b in out number,c out number) as begin b:=a+b;c:=a*2;end;");
    DatabaseMetaData d=c.getMetaData();
    require(values(d.getSchemas(),"TABLE_SCHEM").contains(owner),"schema missing");
    require(values(d.getTables(null,owner,"JDBC_META_%",new String[]{"TABLE"}),"TABLE_NAME").containsAll(Set.of("JDBC_META_PARENT","JDBC_META_CHILD")),"tables missing");
    require(values(d.getColumns(null,owner,"JDBC_META_PARENT","%"),"COLUMN_NAME").equals(Set.of("ID","NOTE")),"columns mismatch");
    require(values(d.getPrimaryKeys(null,owner,"JDBC_META_PARENT"),"COLUMN_NAME").equals(Set.of("ID")),"primary key mismatch");
    require(values(d.getImportedKeys(null,owner,"JDBC_META_CHILD"),"PKTABLE_NAME").equals(Set.of("JDBC_META_PARENT")),"foreign key mismatch");
    require(values(d.getIndexInfo(null,owner,"JDBC_META_PARENT",false,false),"INDEX_NAME").contains("JDBC_META_NOTE_IDX"),"index missing");
    require(values(d.getProcedures(null,owner,"JDBC_META_PROC"),"PROCEDURE_NAME").contains("JDBC_META_PROC"),"procedure missing");
    try(PreparedStatement q=c.prepareStatement("select id,note from jdbc_meta_parent where id=?")){
     q.setInt(1,1);require(q.getMetaData().getColumnCount()==2,"fresh describe");q.executeQuery().close();require(q.getMetaData().getColumnCount()==2,"cached describe");
    }
    try(CallableStatement q=c.prepareCall("begin jdbc_meta_proc(?,?,?);end;")){
     q.setInt(1,5);q.setInt(2,7);q.registerOutParameter(2,Types.NUMERIC);q.registerOutParameter(3,Types.NUMERIC);q.execute();require(q.getInt(2)==12&&q.getInt(3)==10,"OUT/INOUT values");
    }
    System.out.println("PASS schema, tables, columns, keys, indexes, procedures, describe, OUT/INOUT");
   }finally{
    for(String sql:new String[]{"drop procedure jdbc_meta_proc","drop table jdbc_meta_child","drop table jdbc_meta_parent"})try{s.execute(sql);}catch(SQLException e){if(e.getErrorCode()!=942&&e.getErrorCode()!=4043)throw e;}
   }
  }
 }
}
