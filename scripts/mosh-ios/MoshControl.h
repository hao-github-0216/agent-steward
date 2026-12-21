#ifndef MOSH_CONTROL_H
#define MOSH_CONTROL_H

struct MoshControl {
  enum Kind { Resize, Stop };
  int kind;
  int cols;
  int rows;
};

#endif
