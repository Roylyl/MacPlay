#include "macplay_scroll.h"
#include <cassert>
#include <cmath>
int main(){
 MPScrollGesture g;
 assert(!g.begin(-0.1,0.5)&&!g.active);
 assert(g.begin(0.5,0.5));g.move(0.1,-0.2);assert(std::abs(g.x-0.6)<1e-8&&std::abs(g.y-0.3)<1e-8);
 g.move(4,-4);assert(g.x==1&&g.y==0);g.end();assert(!g.active);
 g.move(-1,1);assert(g.x==1&&g.y==0);
 assert(g.begin(0.25,0.75));assert(g.x==0.25&&g.y==0.75);
 assert(g.begin(0.5,0.5));g.scroll(0,20,200,100);assert(std::abs(g.y-0.7)<1e-8);
 g.scroll(0,-30,200,100);assert(std::abs(g.y-0.4)<1e-8);

 MPWheelAccumulator wheel;
 assert(wheel.read(0,60,true,1.0,false,false)==0);
 assert(wheel.read(0,40,true,1.1,false,false)==1);
 assert(wheel.read(80,1,true,1.2,false,false)==0);
 assert(wheel.read(30,1,true,1.3,false,false)==1);
 assert(wheel.read(0,-2,false,1.4,false,false)==0);
 assert(wheel.read(0,-1,false,1.45,false,false)==-1);
 assert(wheel.read(100,0,true,1.5,false,true)==-1);
 assert(wheel.read(0,100,true,1.6,true,false)==-1);
 assert(wheel.read(0,70,true,1.7,false,false)==0);
 assert(wheel.read(0,50,true,2.0,false,false)==0); // Idle gap discards the remainder.
 assert(wheel.read(0,-60,true,2.1,false,false)==0); // Reversing direction starts a new step.
 assert(wheel.read(0,-40,true,2.2,false,false)==-1);
 assert(wheel.read(0,1e10,true,2.3,false,false)==0);
 assert(wheel.read(NAN,1,true,2.4,false,false)==0);
}
