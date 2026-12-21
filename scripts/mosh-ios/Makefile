SOURCES = crypto/base64.cc crypto/crypto.cc crypto/ocb_internal.cc \
    network/network.cc network/transportfragment.cc network/compressor.cc \
    statesync/completeterminal.cc statesync/user.cc \
    terminal/parseraction.cc terminal/parser.cc terminal/parserstate.cc \
    terminal/terminal.cc terminal/terminaldispatcher.cc terminal/terminaldisplay.cc \
    terminal/terminaldisplayinit.cc terminal/terminalframebuffer.cc \
    terminal/terminalfunctions.cc terminal/terminaluserinput.cc \
    util/timestamp.cc frontend/stmclient.cc frontend/terminaloverlay.cc
OBJECTS = $(addprefix $(OBJ_DIR)/,$(SOURCES:.cc=.o)) \
    $(OBJ_DIR)/MoshClient.o $(OBJ_DIR)/userinput.pb.o \
    $(OBJ_DIR)/hostinput.pb.o $(OBJ_DIR)/transportinstruction.pb.o
INCLUDES = -I$(SUPPORT) -I$(PROTO_INCLUDE) -I$(PROTO_GEN) \
    $(addprefix -I$(MOSH_SRC)/src/,include crypto network statesync terminal util frontend)
FLAGS = $(TARGET_FLAGS) -std=c++17 -Os -DNDEBUG -fPIC -fvisibility=hidden \
    -Wno-deprecated-declarations $(INCLUDES)

all: $(OBJ_DIR)/libmosh-client.a

$(OBJ_DIR)/%.o: $(MOSH_SRC)/src/%.cc
	@mkdir -p $(@D)
	$(CXX) $(FLAGS) -c $< -o $@

$(OBJ_DIR)/MoshClient.o: $(SUPPORT)/MoshClient.cc
	@mkdir -p $(@D)
	$(CXX) $(FLAGS) -c $< -o $@

$(OBJ_DIR)/%.pb.o: $(PROTO_GEN)/%.pb.cc
	@mkdir -p $(@D)
	$(CXX) $(FLAGS) -c $< -o $@

$(OBJ_DIR)/libmosh-client.a: $(OBJECTS)
	$(AR) rcs $@ $(OBJECTS)

.PHONY: all
