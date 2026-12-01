-- Run this script as APP with gturackle init --seed classroom.sql.
CREATE TABLE students (
  student_id NUMBER PRIMARY KEY,
  full_name VARCHAR2(60 CHAR) NOT NULL
);

CREATE TABLE scores (
  student_id NUMBER REFERENCES students(student_id),
  assignment VARCHAR2(40 CHAR),
  grade NUMBER(5,2) CHECK (grade BETWEEN 0 AND 100),
  PRIMARY KEY (student_id, assignment)
);

INSERT INTO students VALUES (1, 'ნინო ბერიძე');
INSERT INTO students VALUES (2, 'გიორგი მაისურაძე');
INSERT INTO scores VALUES (1, 'Joins', 95);
INSERT INTO scores VALUES (2, 'Joins', 87.5);

COMMENT ON TABLE STUDENTS IS 'Sample students for SQL exercises';

CREATE VIEW classroom_scores AS
  SELECT s.full_name, g.assignment, g.grade
  FROM students s JOIN scores g ON s.student_id=g.student_id;

COMMIT;
